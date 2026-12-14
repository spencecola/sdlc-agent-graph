/** An in-memory todo list: the example project the build loop works on. */
export function createTodos() {
  const items = [];
  return {
    add(title) {
      const t = String(title ?? "").trim();
      if (!t) throw new Error("a todo needs a title");
      const item = { id: items.length + 1, title: t, done: false };
      items.push(item);
      return item;
    },
    list: () => items.map((i) => ({ ...i })),
  };
}
