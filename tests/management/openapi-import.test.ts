import { describe, expect, it } from "vitest";

import { importOpenApiVocabulary } from "../../src/management/openapi-import";
import type { ServiceVocabulary } from "../../src/control-plane/domain";

const now = "2026-08-05T00:00:00.000Z";

function baseVocabulary(): ServiceVocabulary {
  return {
    serviceId: "projects-api",
    version: 1,
    scopeTypes: [{ id: "project" }],
    scopeHierarchy: [],
    resourceTypes: [],
    pathSpaces: [],
    actions: [],
    permissionProfiles: [
      { id: "object", permissions: [{ id: "read" }, { id: "update" }] },
      { id: "path", permissions: [{ id: "r" }, { id: "w" }] },
    ],
    roleTemplates: [{ id: "viewer", name: "Viewer", grants: [] }],
    subjectKinds: ["User", "ServiceAccount", "Group"],
    claimConventions: { scopeReference: "claimId", authorizationClaim: "azs", authorizationVersion: 1 },
    updatedAt: now,
  };
}

describe("OpenAPI vocabulary import", () => {
  it("derives actions, resources, path spaces, and runtime descriptors", () => {
    const result = importOpenApiVocabulary({
      openapi: "3.1.0",
      info: { title: "Projects", version: "1" },
      paths: {
        "/projects/{projectId}": {
          get: {
            operationId: "getProject",
            "x-authz-action-id": "readProject",
            "x-authz-resource-type": "Project",
            "x-authz-permission-profile": "object",
            "x-authz-permission-id": "read",
          },
        },
        "/files/{path+}": {
          get: {
            operationId: "readFile",
            "x-authz-target-kind": "path",
            "x-authz-resource-type": "PathObject",
            "x-authz-path-space": "files",
            "x-authz-path-param": "path",
            "x-authz-permission-profile": "path",
            "x-authz-permission-id": "r",
          },
        },
      },
    }, baseVocabulary(), now);

    expect(result.vocabulary.version).toBe(2);
    expect(result.vocabulary.resourceTypes.map((value) => value.id)).toEqual(["Project", "PathObject"]);
    expect(result.vocabulary.pathSpaces).toEqual([
      expect.objectContaining({ id: "files", anchorKind: "service" }),
    ]);
    expect(result.authDescriptor.operations).toEqual([
      expect.objectContaining({ operationId: "getProject", pathPattern: "^/projects/(?<projectId>[^/]+)$" }),
      expect.objectContaining({ operationId: "readFile", pathPattern: "^/files/(?<path>.+)$" }),
    ]);
  });

  it("imports a canonical owner independently of the resource ID", () => {
    const { authDescriptor } = importOpenApiVocabulary({
      openapi: "3.1.0",
      paths: {
        "/orgs/{orgId}/reports/{reportId}": { get: {
          "x-authz-resource-id-param": "reportId",
          "x-authz-resource-scope-id-param": "orgId",
        } },
      },
    }, baseVocabulary(), now);
    expect(authDescriptor.operations[0]).toMatchObject({
      resourceId: { source: "path_group", name: "reportId" },
      resourceScopeId: { source: "path_group", name: "orgId" },
    });
  });

  it.each(["missing", "rest", "", 42])("rejects an invalid owner capture (%s)", (parameter) => {
    expect(() => importOpenApiVocabulary({
      openapi: "3.1.0",
      paths: { "/orgs/{orgId}/{rest+}": { get: { "x-authz-resource-scope-id-param": parameter } } },
    }, baseVocabulary(), now)).toThrow("x-authz-resource-scope-id-param must name a non-greedy path parameter");
  });

  it("keeps the anchor in the path passed to policy", () => {
    const { authDescriptor } = importOpenApiVocabulary({
      openapi: "3.1.0",
      paths: { "/projects/{projectId}/files/{rest+}": { get: {
        "x-authz-target-kind": "path",
        "x-authz-resource-type": "Project",
        "x-authz-path-anchor-kind": "resource",
        "x-authz-path-start-param": "projectId",
      } } },
    }, baseVocabulary(), now);
    const operation = authDescriptor.operations[0]!;
    expect(operation.pathSpace).toMatchObject({
      anchorResourceId: { source: "path_group", name: "projectId" },
      path: { source: "path_group", name: "anchoredPath" },
    });
    expect(new RegExp(operation.pathPattern).exec("/projects/alpha/files/shared/guide.pdf")?.groups).toEqual({
      anchoredPath: "alpha/files/shared/guide.pdf", projectId: "alpha", rest: "shared/guide.pdf",
    });
  });
});
