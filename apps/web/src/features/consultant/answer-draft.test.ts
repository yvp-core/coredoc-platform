import { describe, expect, it } from 'vitest';
import type { AskedQuestion } from '@/features/agent-runs/types';
import {
  EMPTY_DRAFT,
  chooseOption,
  hasInput,
  isAnswered,
  isSelected,
  ownAnswerSent,
  returnToOwnAnswer,
  toAnswer,
  writeOwnAnswer,
} from './answer-draft';

function question(multiSelect: boolean): AskedQuestion {
  return {
    question: 'Which formats?',
    header: 'Formats',
    options: [
      { label: 'CSV (Recommended)', description: 'Spreadsheets' },
      { label: 'JSON', description: 'Integrations' },
    ],
    multiSelect,
  };
}

describe('answer drafts', () => {
  it('sends one option or the own answer on a single-choice question, whichever was touched last', () => {
    const single = question(false);
    let draft = chooseOption(single, EMPTY_DRAFT, 'CSV (Recommended)');
    draft = chooseOption(single, draft, 'JSON');
    expect(toAnswer(single, draft)).toEqual({ labels: ['JSON'] });

    draft = writeOwnAnswer(single, draft, '  Plain text  ');
    expect(toAnswer(single, draft)).toEqual({ labels: [], other: 'Plain text' });
    expect(isSelected(single, draft, 'JSON')).toBe(false);
    expect(ownAnswerSent(single, draft)).toBe(true);

    draft = chooseOption(single, draft, 'CSV (Recommended)');
    expect(toAnswer(single, draft)).toEqual({ labels: ['CSV (Recommended)'] });
    expect(isSelected(single, draft, 'CSV (Recommended)')).toBe(true);
    expect(ownAnswerSent(single, draft)).toBe(false);
  });

  it('never erases typed own-answer text when an option is chosen, and focusing it makes it the answer again', () => {
    const single = question(false);
    let draft = writeOwnAnswer(single, EMPTY_DRAFT, 'A long own answer');
    draft = chooseOption(single, draft, 'JSON');
    expect(draft.other).toBe('A long own answer');

    draft = returnToOwnAnswer(single, draft);
    expect(toAnswer(single, draft)).toEqual({ labels: [], other: 'A long own answer' });
    expect(draft.labels).toEqual(['JSON']);
  });

  it('falls back to the chosen option when the own answer is cleared, and ignores focus on an empty box', () => {
    const single = question(false);
    let draft = chooseOption(single, EMPTY_DRAFT, 'JSON');
    expect(returnToOwnAnswer(single, draft)).toBe(draft);
    draft = writeOwnAnswer(single, draft, 'Text');
    draft = writeOwnAnswer(single, draft, '');
    expect(toAnswer(single, draft)).toEqual({ labels: ['JSON'] });
  });

  it('combines options and an own answer on a multi-choice question, toggling options', () => {
    const multi = question(true);
    let draft = chooseOption(multi, EMPTY_DRAFT, 'CSV (Recommended)');
    draft = chooseOption(multi, draft, 'JSON');
    draft = writeOwnAnswer(multi, draft, 'Also XML');
    expect(toAnswer(multi, draft)).toEqual({ labels: ['CSV (Recommended)', 'JSON'], other: 'Also XML' });
    expect(toAnswer(multi, chooseOption(multi, draft, 'JSON'))).toEqual({
      labels: ['CSV (Recommended)'],
      other: 'Also XML',
    });
  });

  it('counts a question as answered only by what would be sent', () => {
    const single = question(false);
    expect(isAnswered(single, EMPTY_DRAFT)).toBe(false);
    expect(isAnswered(single, writeOwnAnswer(single, EMPTY_DRAFT, '   '))).toBe(false);
    expect(isAnswered(single, chooseOption(single, EMPTY_DRAFT, 'JSON'))).toBe(true);
    expect(isAnswered(single, writeOwnAnswer(single, EMPTY_DRAFT, 'Text'))).toBe(true);
    expect(toAnswer(question(true), { labels: ['JSON'], other: '  ', use: 'options' })).toEqual({ labels: ['JSON'] });
    expect(hasInput({ labels: [], other: '  ', use: 'own' })).toBe(false);
    expect(hasInput({ labels: ['JSON'], other: '', use: 'own' })).toBe(true);
  });
});
