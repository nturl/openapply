/**
 * Imported first by the CLI and the MCP server: drops Node's one-line "SQLite is an experimental feature" notice,
 * which users cannot act on. Node prints warnings from a "warning" listener it adds at startup; this swaps that
 * listener for one that prints every other warning the same way.
 */
const printers = process.listeners("warning");
process.removeAllListeners("warning");
process.on("warning", (w: Error) => {
  if (w.name === "ExperimentalWarning" && /sqlite/i.test(w.message)) return;
  for (const p of printers) p(w);
});
export {};
