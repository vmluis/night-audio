import type { EventType } from "../../types/audio";

/** One curated AudioSet class: index into YAMNet's 521 scores. */
export interface ClassEntry {
  index: number;
  name: string;
  category: EventType | "other";
  weight: number;
}

export const CLASS_MAP_URL = `${import.meta.env.BASE_URL}models/yamnet/v1/class-map.json`;

export class ClassMap {
  private readonly byIndex = new Map<number, ClassEntry>();
  private readonly groups = new Map<string, ClassEntry[]>();

  constructor(readonly entries: ClassEntry[]) {
    for (const entry of entries) {
      this.byIndex.set(entry.index, entry);
      const list = this.groups.get(entry.category) ?? [];
      list.push(entry);
      this.groups.set(entry.category, list);
    }
  }

  static async load(url = CLASS_MAP_URL): Promise<ClassMap> {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Could not load the YAMNet class map (HTTP ${response.status}).`);
    }
    return new ClassMap((await response.json()) as ClassEntry[]);
  }

  nameOf(index: number): string {
    return this.byIndex.get(index)?.name ?? `class_${index}`;
  }

  /** Index of a class by its exact AudioSet display name, if curated. */
  indexOfName(name: string): number {
    for (const entry of this.entries) {
      if (entry.name === name) return entry.index;
    }
    return -1;
  }

  /** Positive-weight classes for a category. */
  positives(category: EventType): ClassEntry[] {
    return (this.groups.get(category) ?? []).filter((entry) => entry.weight > 0);
  }

  /** Negative-weight classes (silence, music, hum...) that suppress a category. */
  negatives(): ClassEntry[] {
    return this.entries.filter((entry) => entry.weight < 0);
  }

  topLabels(scores: Float32Array, limit = 4): Array<{ name: string; score: number }> {
    const ranked: Array<{ name: string; score: number }> = [];
    for (const entry of this.entries) {
      if (entry.weight <= 0) continue;
      const score = scores[entry.index] ?? 0;
      if (score > 0.05) ranked.push({ name: entry.name, score });
    }
    return ranked.sort((a, b) => b.score - a.score).slice(0, limit);
  }
}
