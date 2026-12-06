const siteKey = (value) => {
  const site = String(value ?? "").replace(/\/$/, "").toLowerCase();
  return site && !/^https?:\/\//.test(site) ? `https://${site}` : site;
};
const authFailure = (error) => /(?:->\s*(?:401|403)\b|JIRA_AUTH_EXPIRED|->\s*404\b.*requested board cannot be viewed)/i.test(String(error?.message ?? error));

// Keep account failures quiet until every connected account for this site has
// been tried. If all failures are identical, report the shared cause once.
export async function requestWithAccountPool({ accounts = [], site, requestForAccount, fallbackRequest, method, path, body }) {
  const siteId = siteKey(site);
  const candidates = accounts
    .filter((x) => !x.resources?.length || x.resources.some((r) => siteKey(r.url) === siteId))
    .sort((a, b) => Number(Boolean(b.active)) - Number(Boolean(a.active)));
  if (!candidates.length) return fallbackRequest(method, path, body);

  const failures = [];
  for (const item of candidates) {
    try {
      const request = await requestForAccount(item.account, item);
      if (!request) continue;
      return await request(method, path, body);
    } catch (error) {
      if (!authFailure(error)) throw error;
      failures.push({ account: item.account, reason: String(error.message ?? error) });
    }
  }
  if (!failures.length) return fallbackRequest(method, path, body);
  const reasons = [...new Set(failures.map((x) => x.reason))];
  if (reasons.length === 1) throw new Error(reasons[0]);
  throw new Error(`Jira request failed for all connected accounts on ${site}:\n${failures.map((x) => `- ${x.account}: ${x.reason}`).join("\n")}`);
}
