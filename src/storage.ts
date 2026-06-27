import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FILE = path.join(__dirname, "..", "contacted_ids.json");

export function loadContacted(): Set<string> {
  try {
    const raw = fs.readFileSync(FILE, "utf-8");
    return new Set(JSON.parse(raw));
  } catch {
    return new Set();
  }
}

export function saveContacted(ids: Set<string>): void {
  fs.writeFileSync(FILE, JSON.stringify([...ids], null, 2), "utf-8");
}