import { describe, expect, it } from 'vitest';
import { entries, filterAvailableViewEntries } from './viewEntries';

describe('view entry capabilities', () => {
  it('withholds only Terminal while admission is unknown', () => {
    const other = entries.filter((entry) => entry.id !== 'builtin:terminals');
    expect(filterAvailableViewEntries(entries, null)).toEqual(other);
    expect(filterAvailableViewEntries(entries, undefined)).toEqual(other);
  });

  it('withholds Terminal when the server does not mention terminal.local', () => {
    const filtered = filterAvailableViewEntries(entries, { rewind: false });
    expect(filtered.some((entry) => entry.id === 'builtin:terminals')).toBe(false);
  });

  it('drops the Terminal entry when terminal.local is false', () => {
    const filtered = filterAvailableViewEntries(entries, { 'terminal.local': false });
    expect(filtered.some((entry) => entry.to === '/terminals')).toBe(false);
    // Everything else survives: a denied platform must not lose the shell.
    expect(filtered.map((entry) => entry.id)).toEqual(
      entries.filter((entry) => entry.id !== 'builtin:terminals').map((entry) => entry.id),
    );
  });

  it('keeps the Terminal entry when the server enables it', () => {
    const filtered = filterAvailableViewEntries(entries, { 'terminal.local': true });
    expect(filtered.some((entry) => entry.to === '/terminals')).toBe(true);
  });

  it('never filters entries without a capability binding', () => {
    const filtered = filterAvailableViewEntries(entries, {
      'terminal.local': false,
      rewind: false,
      'service.lifecycle': false,
      'terminal.detach': false,
    });
    expect(filtered.map((entry) => entry.to)).toEqual([
      '/', '/editor', '/locker', '/actions', '/automation',
    ]);
  });
});
