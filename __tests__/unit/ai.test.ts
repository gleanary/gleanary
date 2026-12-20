import { describe, it, expect } from 'vitest';
import { truncateContent, EXPLAIN_PROMPT, IMPORTANCE_PROMPT, MAX_CONTENT_LENGTH } from '@/lib/ai';

describe('AI utilities', () => {
  describe('truncateContent', () => {
    it('returns content unchanged when under limit', () => {
      const content = 'Short content';
      expect(truncateContent(content)).toBe(content);
    });

    it('truncates content exceeding MAX_CONTENT_LENGTH', () => {
      const content = 'a'.repeat(MAX_CONTENT_LENGTH + 1000);
      const result = truncateContent(content);
      expect(result.length).toBeLessThanOrEqual(MAX_CONTENT_LENGTH);
    });

    it('appends truncation notice when truncated', () => {
      const content = 'a'.repeat(MAX_CONTENT_LENGTH + 1000);
      const result = truncateContent(content);
      expect(result).toContain('[Content truncated]');
    });

    it('handles empty string', () => {
      expect(truncateContent('')).toBe('');
    });
  });

  describe('system prompts', () => {
    it('exports all system prompts as non-empty strings', () => {
      expect(EXPLAIN_PROMPT).toBeTruthy();
      expect(IMPORTANCE_PROMPT).toBeTruthy();
    });
  });
});
