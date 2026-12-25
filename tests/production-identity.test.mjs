import test from "node:test";
import assert from "node:assert/strict";
import { runtime } from "./apps-script-runtime.mjs";

const expected = "5ffe3e7ce24eee392528db5786546be25f76bbc4fb6b3aeb4717fbf12019a207";
const request = {parameter:{action:"production-scope"}};

test("Production rejects a non-production workbook", () => {
  const app = runtime();
  app.context.setupEEEM12();
  assert.equal(app.context.doGet(request).error, "BAD_ACTION");
});

test("Production identity accepts the expected workbook digest", () => {
  const app = runtime();
  app.context.setupEEEM12();

  const original = app.context.Utilities.computeDigest;
  app.context.Utilities.computeDigest = (_, value) => {
    if (value === "test-workbook") {
      return [...Buffer.from(expected, "hex")];
    }
    return original(_, value);
  };

  const scope = app.context.doGet(request);
  assert.equal(scope.ok, true);
  assert.equal(scope.environment, "production");
  assert.equal(scope.spreadsheet_sha256, expected);
  assert.equal(scope.production_revision, "eeem11-production-1");
  assert.equal(scope.protocol_version, 1);
});