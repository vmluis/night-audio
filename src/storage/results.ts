import type { AnalysisResult } from "../types/analysis";
import { getAll, getAllByIndex, put, remove } from "./idb";
import { fileSignature } from "../types/analysis";

const STORE = "analyses";

export async function saveAnalysis(result: AnalysisResult): Promise<void> {
  try {
    await put(STORE, result);
  } catch (error) {
    // Persisting is a convenience, never a reason to fail an analysis.
    console.warn("Could not persist analysis", error);
  }
}

export async function listAnalyses(): Promise<AnalysisResult[]> {
  try {
    const all = await getAll<AnalysisResult>(STORE);
    return all.sort((a, b) => b.createdAt - a.createdAt);
  } catch {
    return [];
  }
}

export async function findAnalysisForFile(file: {
  name: string;
  size: number;
  lastModified: number;
}): Promise<AnalysisResult | null> {
  try {
    const signature = fileSignature(file);
    const matches = await getAllByIndex<AnalysisResult>(STORE, "fileSignature", signature);
    if (matches.length === 0) return null;
    return matches.sort((a, b) => b.createdAt - a.createdAt)[0] ?? null;
  } catch {
    return null;
  }
}

export async function deleteAnalysis(id: string): Promise<void> {
  try {
    await remove(STORE, id);
  } catch {
    /* ignore */
  }
}
