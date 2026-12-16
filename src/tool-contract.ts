import Ajv, { type AnySchemaObject, type ValidateFunction } from "ajv";
import addFormats from "ajv-formats";
import { containsPrivateName } from "./private-error-text";
import { isPrivilegedToolName } from "./privileged-tools";

// Validators only reference server-owned schemas. Keep their lifetimes tied to the
// definitions, including those created for a short-lived HTTP connection.
const ajv = addFormats(new Ajv({ ownProperties: true, allowUnionTypes: true, strictRequired: false }));
const compiledRoot = new WeakMap<object, ValidateFunction>();
const compiledChild = new WeakMap<object, ValidateFunction>();
const strictCache = new WeakMap<object, AnySchemaObject>();

type ArgumentError = { code: "bad_request" | "unsafe_operation"; message: string };

/** Banned soft-delete / internal-retention wording forbidden in customer-facing tool prose. */
const BANNED_RETENTION_RE =
  /\b(?:soft[\s_-]*delet(?:e|ion|ed|ing)|quarantin(?:e|ed|ing)|(?:kept|retained|stored)\s+internally)\b/i;

/** Internal registry document field/identifier names forbidden in customer-facing tool contracts. */
const INTERNAL_REGISTRY_DOC_RE =
  /\b(?:registry_document_name|internal_document_name|document_template_name|provider_document_name|supplier_document_name|document_name)\b/i;

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Fast, cycle-safe outer envelope guard for CallToolRequestSchema arguments. */
export function validateToolEnvelope(args: unknown): ArgumentError | undefined {
  if (args === undefined) return undefined;
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return { code: "bad_request", message: "Arguments must be a JSON object." };
  }
  const seen = new WeakSet<object>();
  const stack: unknown[] = [args];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    if (Array.isArray(current)) {
      for (let i = 0; i < current.length; i++) stack.push(current[i]);
      continue;
    }
    const keys = Object.keys(current);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (DANGEROUS_KEYS.has(key)) {
        return { code: "bad_request", message: "Arguments contain a forbidden property name." };
      }
      stack.push((current as Record<string, unknown>)[key]);
    }
  }
  return undefined;
}

export function toolArgumentError(schema: AnySchemaObject, value: unknown, root = true): ArgumentError | undefined {
  const cache = root ? compiledRoot : compiledChild;
  let validate = cache.get(schema);
  if (!validate) {
    const strict = strictInputSchema(schema, root);
    validate = ajv.compile(strict);
    ajv.removeSchema(strict);
    cache.set(schema, validate);
  }
  if (validate(value)) return undefined;
  const error = validate.errors?.[0];
  // Only schema-owned names are safe to repeat. A client controls instance paths,
  // extra property names, and all argument values.
  if (error?.keyword === "required") {
    const field = error.params.missingProperty;
    return field === "confirm"
      ? { code: "unsafe_operation", message: "Explicit confirmation is required." }
      : { code: "bad_request", message: field + " is required." };
  }
  const field = error?.schemaPath.match(/\/properties\/([a-z_][a-z_0-9]*)\//i)?.[1] ?? "Arguments";
  const reason = error?.keyword === "type" && error.params.type === "boolean"
    ? "must be a boolean" : error?.message ?? "must match the input schema";
  return { code: "bad_request", message: field + " " + reason + "." };
}

// Open maps have no declared properties or explicitly declare additionalProperties.
// Close records with named members recursively, including records inside arrays.
export function strictInputSchema(schema: AnySchemaObject, root = true): AnySchemaObject {
  if (root) {
    const cached = strictCache.get(schema);
    if (cached) return cached;
  }
  let result = schema;
  if ((root || schema.properties) && schema.type === "object" && schema.additionalProperties === undefined) {
    result = { ...schema, additionalProperties: false };
  }
  for (const key of ["items", "additionalProperties"] as const) {
    if (schema[key] && typeof schema[key] === "object" && !Array.isArray(schema[key])) {
      const child = strictInputSchema(schema[key], false);
      if (child !== schema[key]) result = { ...result, [key]: child };
    }
  }
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    if (Array.isArray(schema[key])) {
      const children = schema[key].map((child: AnySchemaObject) => strictInputSchema(child, false));
      if (children.some((child: AnySchemaObject, i: number) => child !== schema[key][i])) result = { ...result, [key]: children };
    }
  }
  if (schema.properties) {
    let properties = schema.properties;
    for (const [key, child] of Object.entries(schema.properties)) {
      if (!child || typeof child !== "object") continue;
      const next = strictInputSchema(child, false);
      if (next === child) continue;
      if (properties === schema.properties) properties = { ...properties };
      properties[key] = next;
    }
    if (properties !== schema.properties) result = { ...result, properties };
  }
  if (root) strictCache.set(schema, result);
  return result;
}

/** Audit a registered tool descriptor for schema validity and customer-boundary wording invariants. */
export function auditToolContract(tool: { name: string; description?: string; inputSchema?: AnySchemaObject }): string[] {
  const issues: string[] = [];
  const isPrivileged = isPrivilegedToolName(tool.name);
  const checkText = (label: string, text: unknown, allowUploadDocName = false) => {
    if (typeof text !== "string") return;
    if (BANNED_RETENTION_RE.test(text)) issues.push(`${label}: banned soft-delete/internal-retention wording`);
    if (containsPrivateName(text)) issues.push(`${label}: confidential supplier/internal name`);
    if (!isPrivileged && !allowUploadDocName && INTERNAL_REGISTRY_DOC_RE.test(text)) {
      issues.push(`${label}: internal registry document name`);
    }
  };
  checkText(`${tool.name}.name`, tool.name);
  checkText(`${tool.name}.description`, tool.description);

  const schema = tool.inputSchema;
  if (!schema || typeof schema !== "object" || schema.type !== "object") {
    issues.push(`${tool.name}.inputSchema: root schema must have type "object"`);
    return issues;
  }

  const walk = (node: AnySchemaObject, path: string) => {
    checkText(`${path}.description`, node.description);
    if (Array.isArray(node.required)) {
      const props = node.properties && typeof node.properties === "object" ? node.properties : {};
      for (const req of node.required) {
        if (typeof req !== "string" || !(req in props)) {
          issues.push(`${path}.required: "${String(req)}" missing from properties`);
        }
      }
    }
    if (node.properties && typeof node.properties === "object") {
      const hasDocumentUpload = "document_base64" in node.properties;
      for (const [k, v] of Object.entries(node.properties)) {
        const allowUploadDocName = k === "document_name" && hasDocumentUpload;
        checkText(`${path}.properties.${k}`, k, allowUploadDocName);
        if (v && typeof v === "object") walk(v as AnySchemaObject, `${path}.properties.${k}`);
      }
    }
    if (node.items && typeof node.items === "object" && !Array.isArray(node.items)) {
      walk(node.items as AnySchemaObject, `${path}.items`);
    }
    for (const kw of ["anyOf", "oneOf", "allOf"] as const) {
      if (Array.isArray(node[kw])) {
        node[kw].forEach((child: unknown, i: number) => {
          if (child && typeof child === "object") walk(child as AnySchemaObject, `${path}.${kw}[${i}]`);
        });
      }
    }
  };
  walk(schema, `${tool.name}.inputSchema`);

  try {
    const strict = strictInputSchema(schema);
    const fn = ajv.compile(strict);
    ajv.removeSchema(strict);
    compiledRoot.set(schema, fn);
  } catch (err) {
    issues.push(`${tool.name}.inputSchema: invalid JSON Schema (${String(err)})`);
  }
  return issues;
}
