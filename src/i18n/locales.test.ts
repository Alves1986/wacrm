import { describe, expect, it } from 'vitest';
import { resolveLocale } from './locales';

describe('resolveLocale', () => {
  it('defaults to Portuguese with no cookie and no env', () => {
    expect(resolveLocale(undefined, undefined)).toBe('pt');
    expect(resolveLocale(null, '')).toBe('pt');
  });

  it('cookie choice wins over env', () => {
    expect(resolveLocale('en', 'pt')).toBe('en');
    expect(resolveLocale('ko', undefined)).toBe('ko');
  });

  it('env is the fallback when there is no cookie', () => {
    expect(resolveLocale(undefined, 'es')).toBe('es');
  });

  it('invalid values are skipped, never returned', () => {
    expect(resolveLocale('fr', 'es')).toBe('es');
    expect(resolveLocale('pt-BR', 'xx')).toBe('pt');
  });
});
