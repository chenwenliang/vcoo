// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { acquisition, downloadHref, firstTouch, rememberFirstTouch } from './acquisition';

const SITE = 'https://example.com/install';

describe('获取渠道（F18.1b）', () => {
  beforeEach(() => localStorage.clear());

  it('只记来源域名（去掉 www）与推广参数；本站、直接打开不记来源', () => {
    expect(firstTouch(`${SITE}?utm_source=tw&utm_campaign=launch&x=1`, 'https://www.News.example.org/a/b?q=secret')).toEqual({ ref: 'news.example.org', utm_source: 'tw', utm_campaign: 'launch' });
    expect(firstTouch(SITE, 'https://www.example.com/')).toEqual({});
    expect(firstTouch(SITE, '')).toEqual({});
    expect(firstTouch(SITE, 'chrome-extension://abc/popup.html')).toEqual({});
    expect(firstTouch(`${SITE}?utm_source=${'x'.repeat(101)}`, 'not a url')).toEqual({});
  });

  it('只认第一次：之后从别的链接进来不覆盖；直接打开也记一个空的', () => {
    rememberFirstTouch(SITE, '');
    rememberFirstTouch(`${SITE}?utm_source=later`, 'https://other.example/');
    expect(acquisition()).toBeNull();
    localStorage.clear();
    rememberFirstTouch(`${SITE}?utm_source=first`, 'https://a.example/');
    rememberFirstTouch(`${SITE}?utm_source=later`, 'https://b.example/');
    expect(acquisition()).toEqual({ ref: 'a.example', utm_source: 'first' });
  });

  it('下载地址经过服务器，带上渠道', () => {
    expect(downloadHref()).toBe('/api/v1/extension/download');
    rememberFirstTouch(`${SITE}?utm_source=tw&utm_medium=post`, 'https://a.example/');
    expect(downloadHref()).toBe('/api/v1/extension/download?ref=a.example&utm_source=tw&utm_medium=post');
  });

  it('本机记录被改坏：当作没有', () => {
    localStorage.setItem('vco.acquisition', '{bad');
    expect(acquisition()).toBeNull();
    localStorage.setItem('vco.acquisition', '[1]');
    expect(acquisition()).toBeNull();
  });
});
