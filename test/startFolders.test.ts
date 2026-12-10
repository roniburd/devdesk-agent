import { describe, expect, it } from 'vitest';
import { startFolderOf, startFolders } from '../src/core/startFolders';

const all = () => true;

describe('startFolders', () => {
  it('offers the picked folder first, then the recent projects, once each', () => {
    expect(startFolders('/w/b', ['/w/a', '/w/b', '/w/c'], all)).toEqual([
      { name: 'b', dir: '/w/b' },
      { name: 'a', dir: '/w/a' },
      { name: 'c', dir: '/w/c' },
    ]);
  });

  it('leaves out folders that are gone, the picked one too', () => {
    const exists = (d: string) => d !== '/w/gone' && d !== '/w/picked';
    expect(startFolders('/w/picked', ['/w/gone', '/w/a'], exists)).toEqual([{ name: 'a', dir: '/w/a' }]);
  });

  it('names two folders of the same name by their parents too', () => {
    expect(startFolders(undefined, ['/x/app', '/y/app'], all).map((f) => f.name)).toEqual(['x/app', 'y/app']);
  });

  it('offers nothing with no picked folder and no recent projects', () => {
    expect(startFolders(undefined, [], all)).toEqual([]);
    expect(startFolders('', [], all)).toEqual([]);
  });
});

describe('startFolderOf', () => {
  const folders = [
    { name: 'a', dir: '/w/a' },
    { name: 'b', dir: '/w/b' },
  ];

  it('starts in the picked folder when it is offered', () => {
    expect(startFolderOf('/w/b', folders)).toBe('/w/b');
  });

  it('starts in the first folder offered when the picked one is not', () => {
    expect(startFolderOf('/w/gone', folders)).toBe('/w/a');
    expect(startFolderOf(undefined, folders)).toBe('/w/a');
  });

  it('has none to start in when none is offered', () => {
    expect(startFolderOf('/w/a', [])).toBeUndefined();
  });
});
