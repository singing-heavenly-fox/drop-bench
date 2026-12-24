/* ------------------------------------------------------------------
   Central Action Registry + smart-matching engine.

   Processors register their actions here. The UI asks the registry
   for the 3–5 best actions given the current file tray. The registry
   is the single extension point: adding a new processor requires
   zero changes to core UI.
   ------------------------------------------------------------------ */

import type { ActionDefinition, DetectedFile } from './types';

export class ActionRegistry {
  private actions = new Map<string, ActionDefinition>();

  /** Register an action (chainable) */
  register(action: ActionDefinition): this {
    this.actions.set(action.id, action);
    return this;
  }

  get(id: string): ActionDefinition | undefined {
    return this.actions.get(id);
  }

  all(): ActionDefinition[] {
    return Array.from(this.actions.values());
  }

  /**
   * Returns up to 5 actions ranked by relevance for the given files.
   * - Homogeneous tray (all same category): prefer actions for that category.
   *   Mixed tray: prefer actions matching any present category.
   *   2+ PDFs: prioritize merge. 1 PDF: prioritize split.
   */
  getMatchingActions(files: DetectedFile[]): ActionDefinition[] {
    if (files.length === 0) return [];

    const categories = new Set(files.map((f) => f.category));
    const homogeneous = categories.size === 1;
    const [primaryCategory] = categories;

    const eligible = this.all().filter((action) => {
      const countOk = files.length >= action.minFiles;
      const maxOk = action.maxFiles === undefined || files.length <= action.maxFiles;
      if (!countOk || !maxOk) return false;

      if (homogeneous) {
        return action.categories.includes(primaryCategory!);
      }
      return action.categories.some((c) => categories.has(c));
    });

    const scored = eligible.map((action) => {
      let score = 0;

      // Prefer actions matching the primary tray category.
      if (action.categories.includes(primaryCategory!)) score += 10;

      // Bonus when every file shares that single category.
      if (homogeneous && action.categories.length === 1 && action.categories[0] === primaryCategory) {
        score += 10;
      }

      // PDF-specific priority: 2+ PDFs -> merge; 1 PDF -> split.
      if (primaryCategory === 'pdf') {
        if (files.length >= 2 && action.id === 'pdf.merge') score += 25;
        if (files.length === 1 && action.id === 'pdf.split') score += 25;
      }

      return { action, score };
    });

    return scored
      .sort((a, b) => b.score - a.score || a.action.label.localeCompare(b.action.label))
      .slice(0, 12)
      .map((x) => x.action);
  }
}

/** Singleton registry instance */
export const registry = new ActionRegistry();

/** Convenience: register and return the action */
export function registerAction(action: ActionDefinition): ActionDefinition {
  registry.register(action);
  return action;
}
