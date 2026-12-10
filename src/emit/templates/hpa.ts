// src/emit/templates/hpa.ts
import type { HpaScalingRulesConfig, ScalingBehaviorConfig } from "../../types.js";
import {
  ADAPTER_RELEASE_LABEL,
  sanitizeK8sName,
  assertSafeBuildId,
  assertSafeHpaBehavior,
  assertSafePoolName,
  assertSafeReleaseName,
  assertSafeTargetMemory,
  renderKeepAtBirthAnnotations,
} from "./utils.js";

/**
 * Safe default HPA `spec.behavior` for pool and routing-service autoscalers:
 * - `scaleDown` waits 300s and sheds at most 25% of replicas per minute so long-drain
 *   pods (e.g. 120s GKE NEG preStop) do not flap or drop warm capacity abruptly.
 * - `scaleUp` matches the upstream Kubernetes autoscaling/v2 default (0s window,
 *   `selectPolicy: Max`, +100% or +4 pods per 15s) so burst responsiveness is unchanged.
 */
export const DEFAULT_HPA_BEHAVIOR: {
  scaleDown: Required<Pick<HpaScalingRulesConfig, "stabilizationWindowSeconds" | "policies">>;
  scaleUp: Required<HpaScalingRulesConfig>;
} = {
  scaleDown: {
    stabilizationWindowSeconds: 300,
    policies: [{ type: "Percent", value: 25, periodSeconds: 60 }],
  },
  scaleUp: {
    stabilizationWindowSeconds: 0,
    selectPolicy: "Max",
    policies: [
      { type: "Percent", value: 100, periodSeconds: 15 },
      { type: "Pods", value: 4, periodSeconds: 15 },
    ],
  },
};

export function resolveHpaBehavior(
  behavior: ScalingBehaviorConfig | undefined,
  field = "scaling.behavior",
): { scaleDown: HpaScalingRulesConfig; scaleUp: HpaScalingRulesConfig } {
  if (behavior !== undefined) assertSafeHpaBehavior(behavior, field);
  return {
    scaleDown: {
      ...DEFAULT_HPA_BEHAVIOR.scaleDown,
      ...behavior?.scaleDown,
    },
    scaleUp: {
      ...DEFAULT_HPA_BEHAVIOR.scaleUp,
      ...behavior?.scaleUp,
    },
  };
}

function renderScalingRulesYaml(
  key: "scaleDown" | "scaleUp",
  rules: HpaScalingRulesConfig,
): string {
  const lines: string[] = [`    ${key}:`];
  if (rules.stabilizationWindowSeconds !== undefined) {
    lines.push(`      stabilizationWindowSeconds: ${rules.stabilizationWindowSeconds}`);
  }
  if (rules.selectPolicy !== undefined) {
    lines.push(`      selectPolicy: ${rules.selectPolicy}`);
  }
  if (rules.policies && rules.policies.length > 0) {
    lines.push("      policies:");
    for (const p of rules.policies) {
      lines.push(`        - type: ${p.type}`);
      lines.push(`          value: ${p.value}`);
      lines.push(`          periodSeconds: ${p.periodSeconds}`);
    }
  }
  return lines.join("\n");
}

/** Validate and render the HPA `spec.behavior` block (merged over safe defaults). */
export function renderHpaBehaviorYaml(
  behavior: ScalingBehaviorConfig | undefined,
  field: string,
): string {
  const { scaleDown, scaleUp } = resolveHpaBehavior(behavior, field);
  return `  behavior:
${renderScalingRulesYaml("scaleDown", scaleDown)}
${renderScalingRulesYaml("scaleUp", scaleUp)}`;
}

export function renderHPA({
  poolName,
  buildId,
  releaseName,
  targetMemory,
  behavior,
}: {
  poolName: string;
  buildId: string;
  releaseName: string;
  targetMemory?: number;
  behavior?: ScalingBehaviorConfig;
}): string {
  // Sanitize at the point of consumption (AGENTS.md). The three `.Values` lookups below
  // are `minReplicas: {{ … }}` style BARE scalars, so the numbers behind them must be
  // integers — that check lives at their source (values-yaml.ts, N60), since helm resolves
  // them long after this template is written.
  assertSafeReleaseName(releaseName);
  assertSafePoolName(poolName);
  assertSafeBuildId(buildId);
  if (targetMemory !== undefined) {
    assertSafeTargetMemory(targetMemory, `pool "${poolName}" scaling.targetMemory`);
  }
  const behaviorBlock = renderHpaBehaviorYaml(behavior, `pool "${poolName}" scaling.behavior`);
  const memoryMetric =
    targetMemory !== undefined
      ? `
    - type: Resource
      resource:
        name: memory
        target:
          type: Utilization
          averageUtilization: ${targetMemory}`
      : "";

  const deploymentName = sanitizeK8sName(`${releaseName}-${poolName}-${buildId}`);
  // The HPA's own name appends "-hpa" — reserve room for it inside the 63-char
  // limit (a 63-char deployment name would otherwise yield a 67-char HPA name
  // the API server rejects). scaleTargetRef still uses the exact Deployment name.
  const hpaName = sanitizeK8sName(`${releaseName}-${poolName}-${buildId}`, "-hpa");
  const safeBuildId = sanitizeK8sName(buildId);
  return `apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: ${hpaName}
  # GitOps PR2 keep-at-birth (§4.2): per-build resource — see deployment.ts.
${renderKeepAtBirthAnnotations("  ")}  labels:
    ${ADAPTER_RELEASE_LABEL}: "${releaseName}"
    app.kubernetes.io/name: "${releaseName}"
    app.kubernetes.io/component: "${poolName}"
    app.kubernetes.io/version: "${safeBuildId}"
    app.kubernetes.io/managed-by: Helm
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: ${deploymentName}
  minReplicas: {{ (index .Values.pools "${poolName}").replicas.min }}
  maxReplicas: {{ (index .Values.pools "${poolName}").replicas.max }}
  metrics:
    - type: Resource
      resource:
        name: cpu
        target:
          type: Utilization
          averageUtilization: {{ (index .Values.pools "${poolName}").replicas.targetCPU }}${memoryMetric}
${behaviorBlock}
`;
}
