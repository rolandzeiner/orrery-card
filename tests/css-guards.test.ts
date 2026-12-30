/**
 * Two rules of the stylesheet that fail without an error.
 *
 * The host inherits its colour scheme. Home Assistant writes the active
 * theme's scheme to the document's `<meta name="color-scheme">`; a host that
 * declares `color-scheme: light dark` replaces that with the OS preference.
 * Each appearance on ha-card pins the one it draws, which is fine.
 *
 * The narrow tier reaches the card. The host is its own query container
 * (`orrery-card`), and a container never matches its own query, so a `:host`
 * rule inside that `@container` block is dead with a green build. Tokens the
 * tier retunes go on `ha-card`, which everything that reads them sits inside.
 *
 * Node does no layout, so the guards are on the CSS text.
 */
import { describe, expect, it } from "vite-plus/test";

import { cardStyles } from "../src/styles";

const css = cardStyles.cssText.replace(/\/\*[\s\S]*?\*\//g, "");

/** The text from `at` to the brace that closes the block opened after it. */
const block = (at: number): string => {
  let depth = 0;
  for (let i = css.indexOf("{", at); i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}" && --depth === 0) return css.slice(at, i + 1);
  }
  return "";
};

/** Every `@container orrery-card` block. */
const tiers = (): string[] =>
  [...css.matchAll(/@container orrery-card/g)].map((match) => block(match.index));

describe("the stylesheet", () => {
  it("lets the host inherit its colour scheme", () => {
    expect(block(css.indexOf(":host {"))).not.toMatch(/(?<![\w-])color-scheme\s*:/);
  });

  it("never retunes tokens on the container itself", () => {
    expect(tiers().length).toBeGreaterThan(0);
    for (const tier of tiers()) expect(tier).not.toContain(":host");
  });

  it("retunes the narrow card's padding and buttons on ha-card", () => {
    const narrow = tiers().filter((tier) => tier.includes("--orr-control-size"));
    expect(narrow).toHaveLength(1);
    expect(narrow[0]).toMatch(/ha-card\s*\{[^}]*--orr-pad-x:[^}]*--orr-control-size:/);
  });
});
