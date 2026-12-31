import { escapeIcsText, foldIcsLine, formatIcsUtc, isIcsAddress, joinIcsLines } from "@mailflare/plugin-sdk/host/lib/calendar/ics";
import { parseProperty, unescapeText } from "@mailflare/plugin-sdk/host/lib/calendar/invite";
import { MAX_DEPTH, MAX_PARAM_VALUE, MAX_PROPERTIES } from "@mailflare/plugin-sdk/host/lib/dav/content-lines";
import type { ICalComponent, ICalProperty, RawIcsComponent, RawIcsDocument, RawIcsLine, RawIcsProperty } from "./jscalendar-types";

/** Inputs above this are not a calendar the converter accepts; callers cap stored bodies at 1 MiB anyway. */
export const MAX_ICS_INPUT = 2 * 1024 * 1024;

export { escapeIcsText, formatIcsUtc, isIcsAddress, joinIcsLines };

export type RawItem = RawIcsComponent["items"][number];

/** Folds a line at 75 octets with the document's own line ending (RFC 5545 section 3.1). */
export function foldLineWithEol(line: string, eol: string): string {
	if (line.length <= 75) {
		// Always measure UTF-8 bytes, but skip the encoder for the common ASCII case over 75.
		const bytes = new TextEncoder().encode(line).length;
		if (bytes <= 75) return line;
	}
	const encoder = new TextEncoder();
	if (encoder.encode(line).length <= 75) return line;
	const parts: string[] = [];
	let current = "";
	let size = 0;
	let limit = 75;
	for (const char of line) {
		const bytes = encoder.encode(char).length;
		if (size + bytes > limit && current) {
			parts.push(current);
			current = "";
			size = 0;
			limit = 74;
		}
		current += char;
		size += bytes;
	}
	parts.push(current);
	return parts.join(`${eol} `);
}

/** Physical lines with their exact terminators; a body without a trailing newline keeps its last line unchanged. */
function physicalLines(text: string): { content: string; eol: string }[] {
	const lines: { content: string; eol: string }[] = [];
	let start = 0;
	while (start < text.length) {
		let index = start;
		while (index < text.length && text[index] !== "\n" && text[index] !== "\r") index++;
		let eol = "";
		if (index < text.length) {
			if (text[index] === "\r" && text[index + 1] === "\n") {
				eol = "\r\n";
				index += 2;
			} else {
				eol = text[index];
				index++;
			}
		}
		lines.push({ content: text.slice(start, index - eol.length), eol });
		start = index;
	}
	return lines;
}

type Logical = { raw: string; text: string; eol: string };

/** Groups continuation lines into logical lines, keeping the exact physical bytes in `raw`. */
function logicalLines(text: string): Logical[] | null {
	const physical = physicalLines(text);
	const logical: Logical[] = [];
	let current: Logical | null = null;
	for (const { content, eol } of physical) {
		if (current && (content.startsWith(" ") || content.startsWith("\t"))) {
			current.raw += content + eol;
			current.text += content.slice(1);
			continue;
		}
		if (current) logical.push(current);
		current = { raw: content + eol, text: content, eol };
		if (logical.length > MAX_PROPERTIES) return null;
	}
	if (current) logical.push(current);
	if (logical.length > MAX_PROPERTIES) return null;
	return logical;
}

function propertyOf(line: Logical): RawIcsProperty | null {
	const text = line.text.charCodeAt(0) === 0xfeff ? line.text.slice(1) : line.text;
	const parsed = parseProperty(text);
	if (!parsed) return null;
	if (Object.values(parsed.params).some((value) => value.length > MAX_PARAM_VALUE)) return null;
	return { raw: line.raw, text, eol: line.eol, name: parsed.name, params: parsed.params, value: parsed.value };
}

/** True when a raw item is a parsed property (not a child component or junk line). */
export function isRawProp(item: RawItem): item is RawIcsProperty {
	return "name" in item && "params" in item && "raw" in item && !("items" in item);
}

export function isRawComponent(item: RawItem): item is RawIcsComponent {
	return "items" in item;
}

/**
 * Parses an iCalendar body into a component tree that keeps every physical line verbatim. Bounded by the same
 * property, depth and parameter limits as the DAV reader; returns null when the body is not one balanced VCALENDAR.
 */
export function parseRawCalendar(text: string): RawIcsDocument | null {
	if (typeof text !== "string" || text.length > MAX_ICS_INPUT) return null;
	const lines = logicalLines(text);
	if (!lines || !lines.length) return null;
	const eol = lines[0].eol || "\r\n";
	let before = "";
	let after = "";
	const rootStack: RawIcsComponent[] = [];
	let root: RawIcsComponent | null = null;
	let seenRootEnd = false;
	for (const line of lines) {
		if (seenRootEnd) {
			after += line.raw;
			continue;
		}
		const prop = propertyOf(line);
		if (!prop) {
			if (!root) {
				if (line.text.trim() !== "") return null;
				before += line.raw;
			} else {
				rootStack[rootStack.length - 1].items.push({ kind: "junk", raw: line.raw });
			}
			continue;
		}
		if (prop.name === "BEGIN") {
			const name = prop.value.trim().toUpperCase();
			if (!root) {
				if (name !== "VCALENDAR" || rootStack.length) return null;
				const component: RawIcsComponent = { name, begin: prop, end: prop, items: [] };
				root = component;
				rootStack.push(component);
			} else {
				if (rootStack.length >= MAX_DEPTH) return null;
				const component: RawIcsComponent = { name, begin: prop, end: prop, items: [] };
				rootStack[rootStack.length - 1].items.push(component);
				rootStack.push(component);
			}
			continue;
		}
		if (prop.name === "END") {
			const name = prop.value.trim().toUpperCase();
			const current = rootStack[rootStack.length - 1];
			if (!current || current.name !== name) return null;
			current.end = prop;
			rootStack.pop();
			if (!rootStack.length) seenRootEnd = true;
			continue;
		}
		if (!root) return null;
		rootStack[rootStack.length - 1].items.push(prop);
	}
	if (!root || rootStack.length || !seenRootEnd) return null;
	// Anything after END:VCALENDAR other than whitespace is not a valid calendar resource.
	if (after.replace(/\s+/g, "") !== "" && after.replace(/\s+/g, "").length > 0) return null;
	return { root, before, after, eol };
}

export function serializeRawItem(item: RawItem): string {
	if (isRawComponent(item)) {
		let out = item.begin.raw;
		for (const child of item.items) out += serializeRawItem(child);
		out += item.end.raw;
		return out;
	}
	return item.raw;
}

export function serializeRawCalendar(doc: RawIcsDocument): string {
	return doc.before + serializeRawItem(doc.root) + doc.after;
}

/** The raw serializer for a single component. */
export function serializeRawComponent(component: RawIcsComponent): string {
	return serializeRawItem(component);
}

export function rawPropFromText(line: string, eol = "\r\n"): RawIcsProperty {
	const parsed = parseProperty(line) ?? { name: line.split(/[;:]/, 1)[0].toUpperCase(), params: {}, value: "" };
	return { raw: foldLineWithEol(line, eol) + eol, text: line, eol, name: parsed.name, params: parsed.params, value: parsed.value };
}

function parameterNeedsQuote(value: string): boolean {
	return /[;:,]/.test(value) || value.length === 0;
}

export function serializeParams(params: Record<string, string>): string {
	let out = "";
	for (const [name, value] of Object.entries(params)) {
		const quoted = parameterNeedsQuote(value) ? `"${value.replace(/"/g, "")}"` : value;
		out += `;${name}=${quoted}`;
	}
	return out;
}

/** Builds a property line with parameters and folds it with the document's line ending. */
export function makeRawProp(name: string, params: Record<string, string>, value: string, eol = "\r\n"): RawIcsProperty {
	const text = `${name}${serializeParams(params)}:${value}`;
	return { raw: foldLineWithEol(text, eol) + eol, text, eol, name, params, value };
}

/** Builds a BEGIN/END wrapped component from its items. */
export function makeRawComponent(name: string, items: RawItem[], eol = "\r\n"): RawIcsComponent {
	const begin = rawPropFromText(`BEGIN:${name}`, eol);
	const end = rawPropFromText(`END:${name}`, eol);
	return { name, begin, end, items };
}

export function rawProps(component: RawIcsComponent, name?: string): RawIcsProperty[] {
	const out: RawIcsProperty[] = [];
	for (const item of component.items) if (isRawProp(item) && (!name || item.name === name)) out.push(item);
	return out;
}

export function rawChildren(component: RawIcsComponent, name?: string): RawIcsComponent[] {
	const out: RawIcsComponent[] = [];
	for (const item of component.items) if (isRawComponent(item) && (!name || item.name === name)) out.push(item);
	return out;
}

export function firstRawProp(component: RawIcsComponent, name: string): RawIcsProperty | undefined {
	for (const item of component.items) if (isRawProp(item) && item.name === name) return item;
	return undefined;
}

/**
 * Replaces every property whose name is in `names` with `replacements` at the position of the first match, or inserts
 * them before the first child component when the property did not exist. Everything else keeps its raw bytes.
 */
export function replaceRawProps(component: RawIcsComponent, names: string[], replacements: RawIcsProperty[]): void {
	if (!replacements.length) {
		removeRawProps(component, names);
		return;
	}
	let insertAt = -1;
	for (let index = 0; index < component.items.length; ) {
		const item = component.items[index];
		if (isRawProp(item) && names.includes(item.name)) {
			if (insertAt < 0) insertAt = index;
			component.items.splice(index, 1);
			if (insertAt > index) insertAt--;
		} else index++;
	}
	if (insertAt < 0) {
		const firstChild = component.items.findIndex((item) => isRawComponent(item));
		insertAt = firstChild < 0 ? component.items.length : firstChild;
	}
	component.items.splice(insertAt, 0, ...replacements);
}

export function removeRawProps(component: RawIcsComponent, names: string[]): void {
	component.items = component.items.filter((item) => !(isRawProp(item) && names.includes(item.name)));
}

/** Inserts a component after the last existing component of its kind (or before END when none). */
export function insertRawChild(component: RawIcsComponent, child: RawIcsComponent, afterName?: string): void {
	let insertAt = component.items.length;
	if (afterName) {
		for (let index = component.items.length - 1; index >= 0; index--) {
			const item = component.items[index];
			if (isRawComponent(item) && item.name === afterName) {
				insertAt = index + 1;
				break;
			}
		}
	}
	component.items.splice(insertAt, 0, child);
}

/** The raw response representation of the unknown parts of a calendar body (only built when requested). */
export function toIcalComponent(component: RawIcsComponent, skip?: (property: RawIcsProperty) => boolean): ICalComponent {
	const properties: ICalProperty[] = [];
	const components: ICalComponent[] = [];
	for (const item of component.items) {
		if (isRawProp(item)) {
			if (skip?.(item)) continue;
			const property: ICalProperty = { name: item.name, value: item.value };
			if (Object.keys(item.params).length) property.params = { ...item.params };
			properties.push(property);
		} else if (isRawComponent(item)) {
			components.push(toIcalComponent(item));
		}
	}
	const result: ICalComponent = { "@type": "ICalComponent", name: component.name };
	if (properties.length) result.properties = properties;
	if (components.length) result.components = components;
	return result;
}

/** Unescaped TEXT value of a property. */
export function propText(prop: RawIcsProperty | undefined): string {
	return prop ? unescapeText(prop.value).trim() : "";
}

/** Quote a parameter value when it contains characters RFC 5545 requires quoting for. */
export const quoteParam = (value: string): string => (parameterNeedsQuote(value) ? `"${value.replace(/"/g, "")}"` : value);

/** Splits a comma-separated TEXT list (CATEGORIES) into unescaped values. */
export function splitTextList(value: string): string[] {
	const out: string[] = [];
	let current = "";
	for (let index = 0; index < value.length; index++) {
		const char = value[index];
		if (char === "\\" && index + 1 < value.length) {
			const next = value[++index];
			if (next === ",") current += ",";
			else if (next === "n" || next === "N") current += "\n";
			else current += next;
		} else if (char === ",") {
			out.push(current);
			current = "";
		} else current += char;
	}
	out.push(current);
	return out.map((item) => item.trim()).filter(Boolean);
}

export function isRawLine(value: unknown): value is RawIcsLine {
	return !!value && typeof value === "object" && typeof (value as RawIcsLine).raw === "string";
}
