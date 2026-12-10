import { describe, expect, it } from "vitest";
import {
  deriveImageRepositories,
  LEGACY_IMAGE_REPOSITORY_PREFIX,
  LEGACY_ROUTING_SERVICE_REPOSITORY,
  resolveImageRepositoriesFromMetadata,
} from "../src/image-repositories.js";
import { assertSafeImageRepository } from "../src/emit/templates/utils.js";

describe("image repository derivation", () => {
  it("defaults to release-scoped repositories so apps sharing a registry stay isolated", () => {
    const blog = deriveImageRepositories({
      releaseName: "blog",
      pools: ["ssr", "api"],
      containerStrategy: "traced-assets",
    });
    const shop = deriveImageRepositories({
      releaseName: "shop",
      pools: ["ssr", "api"],
      containerStrategy: "traced-assets",
    });

    expect(blog).toEqual({
      shared: "blog",
      pools: { ssr: "blog-ssr", api: "blog-api" },
      routingService: "blog-routing-service",
    });
    expect(shop).toEqual({
      shared: "shop",
      pools: { ssr: "shop-ssr", api: "shop-api" },
      routingService: "shop-routing-service",
    });
    expect(blog.pools.ssr).not.toBe(shop.pools.ssr);
    expect(blog.routingService).not.toBe(shop.routingService);
  });

  it("uses the single shared repository for every pool under shared-image", () => {
    const repos = deriveImageRepositories({
      releaseName: "docs",
      pools: ["ssr", "api"],
      containerStrategy: "shared-image",
    });
    expect(repos).toEqual({
      shared: "docs",
      pools: { ssr: "docs", api: "docs" },
      routingService: "docs-routing-service",
    });
  });

  it("supports explicit repositoryPrefix (flat or nested) and routingServiceRepository overrides", () => {
    expect(
      deriveImageRepositories({
        releaseName: "blog",
        pools: ["default"],
        containerStrategy: "traced-assets",
        repositoryPrefix: "apps/blog",
      }),
    ).toEqual({
      shared: "apps/blog",
      pools: { default: "apps/blog-default" },
      routingService: "apps/blog-routing-service",
    });

    // Legacy migration override keeps exact pre-change package names.
    expect(
      deriveImageRepositories({
        releaseName: "blog",
        pools: ["default"],
        containerStrategy: "traced-assets",
        repositoryPrefix: LEGACY_IMAGE_REPOSITORY_PREFIX,
        routingServiceRepository: LEGACY_ROUTING_SERVICE_REPOSITORY,
      }),
    ).toEqual({
      shared: "nextjs-app",
      pools: { default: "nextjs-app-default" },
      routingService: "routing-service",
    });
  });

  it("reads and validates imageRepositories from build-metadata.json, falling back to legacy names for pre-upgrade builds", () => {
    const fromRecorded = resolveImageRepositoriesFromMetadata({
      metadata: {
        imageRepositories: {
          shared: "custom/app",
          pools: { ssr: "custom/app-ssr" },
          routingService: "custom/routing",
        },
      },
      releaseName: "blog",
      pools: ["ssr"],
      containerStrategy: "traced-assets",
    });
    expect(fromRecorded).toEqual({
      shared: "custom/app",
      pools: { ssr: "custom/app-ssr" },
      routingService: "custom/routing",
    });

    // Pre-upgrade build-metadata.json lacks imageRepositories; staged chart still uses legacy names.
    const legacyFallback = resolveImageRepositoriesFromMetadata({
      metadata: {},
      releaseName: "blog",
      pools: ["ssr"],
      containerStrategy: "traced-assets",
    });
    expect(legacyFallback).toEqual({
      shared: "nextjs-app",
      pools: { ssr: "nextjs-app-ssr" },
      routingService: "routing-service",
    });

    const legacyShared = resolveImageRepositoriesFromMetadata({
      metadata: {},
      releaseName: "blog",
      pools: ["ssr"],
      containerStrategy: "shared-image",
    });
    expect(legacyShared).toEqual({
      shared: "nextjs-app",
      pools: { ssr: "nextjs-app" },
      routingService: "routing-service",
    });
  });

  it("rejects routingServiceRepository collisions with pool or shared repositories", () => {
    expect(() =>
      deriveImageRepositories({
        releaseName: "blog",
        pools: ["ssr", "api"],
        containerStrategy: "traced-assets",
        routingServiceRepository: "blog-ssr",
      }),
    ).toThrow(/Image repository collision/);

    expect(() =>
      deriveImageRepositories({
        releaseName: "blog",
        pools: ["ssr"],
        containerStrategy: "shared-image",
        routingServiceRepository: "blog",
      }),
    ).toThrow(/Image repository collision/);

    expect(() =>
      resolveImageRepositoriesFromMetadata({
        metadata: {
          imageRepositories: {
            shared: "blog",
            pools: { ssr: "blog-ssr" },
            routingService: "blog-ssr",
          },
        },
        releaseName: "blog",
        pools: ["ssr"],
        containerStrategy: "traced-assets",
      }),
    ).toThrow(/Image repository collision/);

    expect(() =>
      resolveImageRepositoriesFromMetadata({
        metadata: {
          imageRepositories: {
            shared: "blog",
            pools: { ssr: "blog-same", api: "blog-same" },
            routingService: "blog-routing-service",
          },
        },
        releaseName: "blog",
        pools: ["ssr", "api"],
        containerStrategy: "traced-assets",
      }),
    ).toThrow(/Image repository collision/);
  });

  it("rejects unsafe repository names and malformed metadata at the point of consumption", () => {
    for (const bad of [
      "",
      "/leading",
      "trailing/",
      "UpperCase",
      "repo:tag",
      "repo@sha256:" + "a".repeat(64),
      "bad..segment",
      "repo\nINJECT: true",
      "repo space",
    ]) {
      expect(() => assertSafeImageRepository(bad), bad).toThrow(/Invalid image repository/);
    }
    expect(() =>
      resolveImageRepositoriesFromMetadata({
        metadata: {
          imageRepositories: {
            shared: "blog",
            pools: { ssr: "BAD REPO" },
            routingService: "blog-routing-service",
          },
        },
        releaseName: "blog",
        pools: ["ssr"],
        containerStrategy: "traced-assets",
      }),
    ).toThrow(/Invalid build-metadata\.json imageRepositories\.pools\.ssr/);
  });
});
