import { test } from "node:test";
import assert from "node:assert/strict";
import { createTodos } from "../src/todos.js";

test("AC-1: a todo added is listed with its title, not done", () => {
  const todos = createTodos();
  todos.add("buy milk");
  assert.deepEqual(todos.list(), [{ id: 1, title: "buy milk", done: false }]);
});

test("AC-2: a todo with an empty title is refused, and nothing is added", () => {
  const todos = createTodos();
  assert.throws(() => todos.add("   "), /needs a title/);
  assert.deepEqual(todos.list(), []);
});
