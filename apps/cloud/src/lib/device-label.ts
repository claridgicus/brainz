/** A readable name for a browser in the notifications list, e.g. "Chrome on Android". */
export function deviceLabel(userAgent: string): string {
  const pick = (rules: [RegExp, string][], fallback: string): string => rules.find(([re]) => re.test(userAgent))?.[1] ?? fallback;
  const browser = pick(
    [
      [/Edg(e|A|iOS)?\//, "Edge"],
      [/OPR\//, "Opera"],
      [/SamsungBrowser\//, "Samsung Internet"],
      [/(Firefox|FxiOS)\//, "Firefox"],
      [/(Chrome|CriOS)\//, "Chrome"],
      [/Safari\//, "Safari"],
    ],
    "Browser",
  );
  const system = pick(
    [
      [/iPhone/, "iPhone"],
      [/iPad/, "iPad"],
      [/Android/, "Android"],
      [/Windows/, "Windows"],
      [/CrOS/, "ChromeOS"],
      [/Mac OS X/, "Mac"],
      [/Linux/, "Linux"],
    ],
    "",
  );
  // Safari installed to an iOS home screen leaves "Safari/" out.
  const name = browser === "Browser" && /iPhone|iPad/.test(system) ? "Brainz app" : browser;
  return system ? `${name} on ${system}` : name;
}
