import { describe, expect, it } from 'vitest';
import { isVcoExtensionRedirect } from './extension';

const VCO = 'abcdefghijklmnopabcdefghijklmnop';
const OTHER = 'ponmlkjihgfedcbaponmlkjihgfedcba';

/** 插件专用登录窗口的回调地址：只把一次性登录码交给 VCO 插件（M4.8 F4） */
describe('isVcoExtensionRedirect（M4.8 F4）', () => {
  it('已登记的 VCO 插件可以', () => {
    expect(isVcoExtensionRedirect(`https://${VCO}.chromiumapp.org/`, [VCO])).toBe(true);
    expect(isVcoExtensionRedirect(`https://${VCO}.chromiumapp.org/auth/cb`, [OTHER, VCO])).toBe(true);
  });
  it('别的插件不行', () => {
    expect(isVcoExtensionRedirect(`https://${OTHER}.chromiumapp.org/`, [VCO])).toBe(false);
  });
  it('没有登记任何插件时一律不行', () => {
    expect(isVcoExtensionRedirect(`https://${VCO}.chromiumapp.org/`, [])).toBe(false);
  });
  it('不像插件回调的地址不行', () => {
    expect(isVcoExtensionRedirect(`https://${VCO}.chromiumapp.org.evil.com/`, [VCO])).toBe(false);
    expect(isVcoExtensionRedirect(`http://${VCO}.chromiumapp.org/`, [VCO])).toBe(false);
    expect(isVcoExtensionRedirect(`https://${VCO}.chromiumapp.org/?x=1`, [VCO])).toBe(false);
  });
});
