/** Real workflows carry huge feature configs (documents_allowed is about 157 KB, larger once expanded):
 *  a read shows each value up to this size and a marker instead of the rest. */
const MAX_VALUE_CHARS = 800;

function summarizeValue(v: any): any {
  const s = (() => {
    try {
      return JSON.stringify(v) ?? ""; // undefined has no JSON
    } catch {
      return "";
    }
  })();
  if (s.length <= MAX_VALUE_CHARS) return v;
  if (Array.isArray(v)) return { _omitted: true, _type: "array", _items: v.length, _bytes: s.length };
  if (v && typeof v === "object") {
    return { _omitted: true, _type: "object", _keys: Object.keys(v).length, _bytes: s.length, _sample_keys: Object.keys(v).slice(0, 8) };
  }
  return { _omitted: true, _bytes: s.length };
}

export function summarizeConfig(config: any): any {
  if (!config || typeof config !== "object") return config;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(config)) out[k] = summarizeValue(v);
  return out;
}

/** A workflow's settings row with every value readable: the big allow-lists of its features become markers. */
export function summarizeWorkflow(workflow: any): any {
  if (!workflow || typeof workflow !== "object" || Array.isArray(workflow)) return workflow;
  const { features, ...settings } = workflow;
  const readable = (feature: any) =>
    feature && typeof feature === "object" ? { ...feature, ...(feature.config && { config: summarizeConfig(feature.config) }) } : feature;

  return {
    ...summarizeConfig(settings),
    ...("features" in workflow && { features: Array.isArray(features) ? features.map(readable) : features }),
  };
}
