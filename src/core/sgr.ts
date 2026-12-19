// The color and style codes (SGR) of a text: whether it has any, and the text without
// them. Apart from ansi.ts, which draws them: the page's start needs only this.

// Program reports can contain literal control data. Interpret only color and style there.
export const SGR = /\x1b\[([0-9;:]*)(m)/g;
export const hasSgr = (text: string) => text.search(SGR) >= 0;
export const stripSgr = (text: string) => text.replace(SGR, "");
