/** Odpověď na `state/summary.json` ze security-watch pro testy celého cronu. */
export const summary = (over: Record<string, unknown> = {}) => ({
  schema: "security-watch/summary@1", generated_at: new Date().toISOString(), errors: [], repos: {}, zero_wire: [], ...over,
});
/** GitHub API: souhrn security-watch, jinak registr. */
export const github = (url: string, inventory: string, generatedAt?: Date) =>
  new Response(url.endsWith("state/summary.json") ? JSON.stringify(summary(generatedAt && { generated_at: generatedAt.toISOString() })) : inventory);
