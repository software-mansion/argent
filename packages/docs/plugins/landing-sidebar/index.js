// @ts-check
/**
 * Publishes the sidebar of the default product as global data, so the landing page
 * renders the same sidebar as a docs page.
 */

const { toSidebarsProp } = require("@docusaurus/plugin-content-docs/lib/props.js");

const DOCS_PLUGIN = "docusaurus-plugin-content-docs";

/** @returns {import('@docusaurus/types').Plugin} */
module.exports = function landingSidebarPlugin() {
  return {
    name: "argent/landing-sidebar",
    allContentLoaded({ allContent, actions }) {
      const docs = /** @type {import('@docusaurus/plugin-content-docs').LoadedContent} */ (
        allContent[DOCS_PLUGIN].default
      );
      const version = docs.loadedVersions.find((candidate) => candidate.isLast);
      if (!version) {
        throw new Error("The default docs instance has no current version");
      }
      // sidebars.js defines one sidebar, which every product shares.
      const [name, items] = Object.entries(toSidebarsProp(version))[0];
      actions.setGlobalData({ name, items });
    },
  };
};
