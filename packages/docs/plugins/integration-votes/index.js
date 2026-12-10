// @ts-check
/**
 * Fetches the 👍 count of every Argent Cloud integration vote issue at build time and
 * publishes it as global data, so the IntegrationVotes component shows the counts
 * without JavaScript. The component fetches the same URL again in the browser.
 */

const VOTES_URL =
  "https://api.github.com/repos/software-mansion/argent/issues?labels=cloud-integration-vote&state=all";

/** @returns {Record<string, string>} */
function requestHeaders() {
  const token = process.env.GITHUB_TOKEN;
  return {
    Accept: "application/vnd.github+json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

/** @returns {Promise<Record<string, number>>} */
async function fetchVotes() {
  const response = await fetch(VOTES_URL, { headers: requestHeaders() });
  if (!response.ok) {
    throw new Error(`GitHub answered ${response.status}`);
  }
  /** @type {{ number: number, reactions: Record<string, number> }[]} */
  const issues = await response.json();
  return Object.fromEntries(issues.map((issue) => [issue.number, issue.reactions["+1"]]));
}

/** @returns {import('@docusaurus/types').Plugin<Record<string, number>>} */
module.exports = function integrationVotesPlugin() {
  return {
    name: "argent/integration-votes",
    async loadContent() {
      try {
        return await fetchVotes();
      } catch (error) {
        console.warn(`[integration-votes] Building without vote counts: ${String(error)}`);
        return {};
      }
    },
    contentLoaded({ content, actions }) {
      actions.setGlobalData({ url: VOTES_URL, votes: content });
    },
  };
};
