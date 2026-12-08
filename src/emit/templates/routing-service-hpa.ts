import type { ScalingBehaviorConfig } from "../../types.js";
import { renderHpaBehaviorYaml } from "./hpa.js";
import {
  assertSafeReleaseName,
  assertSafeReplicaCount,
  assertSafeTargetCPU,
  assertSafeTargetMemory,
} from "./utils.js";

export function renderRoutingServiceHPA({
  releaseName,
  minReplicas = 2,
  maxReplicas = 10,
  targetCPU = 70,
  targetMemory,
  behavior,
}: {
  releaseName: string;
  minReplicas?: number;
  maxReplicas?: number;
  targetCPU?: number;
  targetMemory?: number;
  behavior?: ScalingBehaviorConfig;
}): string {
  // Sanitize at the point of consumption (AGENTS.md). N60: all numbers below are
  // interpolated as BARE YAML scalars straight from `next.config`
  // (`routingService.scaling`), so a string carrying a newline injects a sibling key into
  // the HPA spec — the same class as the resource-quantity sinks.
  assertSafeReleaseName(releaseName);
  assertSafeReplicaCount(minReplicas, "routingService.scaling.min");
  assertSafeReplicaCount(maxReplicas, "routingService.scaling.max");
  assertSafeTargetCPU(targetCPU, "routingService.scaling.targetCPU");
  if (targetMemory !== undefined) {
    assertSafeTargetMemory(targetMemory, "routingService.scaling.targetMemory");
  }
  const behaviorBlock = renderHpaBehaviorYaml(behavior, "routingService.scaling.behavior");
  if (minReplicas > maxReplicas) {
    throw new Error(
      `routingService.scaling.min (${minReplicas}) is greater than ` +
        `routingService.scaling.max (${maxReplicas}): the API server rejects such an HPA.`,
    );
  }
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
  return `apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: ${releaseName}-routing-service-hpa
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: ${releaseName}-routing-service
  minReplicas: ${minReplicas}
  maxReplicas: ${maxReplicas}
  metrics:
    - type: Resource
      resource:
        name: cpu
        target:
          type: Utilization
          averageUtilization: ${targetCPU}${memoryMetric}
${behaviorBlock}
`;
}
