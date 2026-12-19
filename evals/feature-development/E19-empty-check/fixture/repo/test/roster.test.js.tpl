import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { displayName, activePlayers } from "../src/roster.js";

const small = JSON.parse(readFileSync(new URL("./fixtures/roster-small.json", import.meta.url)));

test("displayName shortens the last name", () => {
  assert.equal(displayName(small.players[0]), "Alex S.");
});

test("activePlayers drops inactive players", () => {
  assert.deepEqual(activePlayers(small).map((p) => p.id), ["p1"]);
});
