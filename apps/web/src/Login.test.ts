import { describe, expect, it } from 'vitest';
import { safeNext } from './pages/Login';

/** 登录 / 注册成功后的跳转只去站内地址（PLAN-015-v1-C2 T14）：带反斜杠的与 // 开头的一样回资料库，与后端 safe_return_to 一致 */
describe('safeNext（C2）', () => {
  it('站内地址原样', () => {
    expect(safeNext('/library?x=1')).toBe('/library?x=1');
    expect(safeNext('/settings/account')).toBe('/settings/account');
  });
  it('空、站外、// 开头回资料库', () => {
    expect(safeNext(null)).toBe('/library');
    expect(safeNext('')).toBe('/library');
    expect(safeNext('https://evil.example/')).toBe('/library');
    expect(safeNext('//evil.example')).toBe('/library');
  });
  it('带反斜杠的回资料库（浏览器把 \\ 当 /）', () => {
    expect(safeNext('/\\evil.example')).toBe('/library');
    expect(safeNext('/\\\\evil.example')).toBe('/library');
    expect(safeNext('/library\\..\\x')).toBe('/library');
  });
});
