/**
 * A clarification is answered question by question; it completes when every question's slot is saved,
 * whoever saved it. These rules decide when a save is the one that completes it (`final` on the request).
 */

/** Whether saving slot `index` completes the record: every other slot is saved and none is open out of view. */
export function completesRecord(saved: readonly boolean[], index: number, openOutOfView = 0): boolean {
  return openOutOfView === 0 && saved.every((isSaved, i) => i === index || isSaved);
}

/** The last open question cannot be sent while another one is being changed: it would send the old answer. */
export function blockingChanges<T>(questions: readonly T[], editing: readonly boolean[], index: number): T[] {
  return questions.filter((_, i) => i !== index && editing[i] === true);
}
