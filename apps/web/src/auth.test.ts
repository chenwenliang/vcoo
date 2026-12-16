import { describe, expect, it } from 'vitest';
import { emailError, passwordError, type AuthRules } from './auth';

// 与后端 GET /auth/rules 的默认值一致（Settings：email_max_len、password_min_len、password_max_len，auth.PASSWORD_CHARS）
const RULES: AuthRules = { email_max_len: 100, password_min_len: 6, password_max_len: 20, password_pattern: '^[\\x21-\\x7e]+$', mail_available: true, reset_link_minutes: 15, reset_resend_wait_s: 60 };

describe('邮箱规则（F04.9，原型 PROTO-001-v22 P2）', () => {
  it('必填、格式、100 位边界（前后空格不算）', () => {
    expect(emailError('', RULES)).toBe('err.emailRequired');
    expect(emailError('   ', RULES)).toBe('err.emailRequired');
    expect(emailError('a@b', RULES)).toBe('err.emailInvalid');
    expect(emailError('a b@c.com', RULES)).toBe('err.emailInvalid');
    expect(emailError('x'.repeat(88) + '@example.com', RULES)).toBe(''); // 100 位
    expect(emailError('x'.repeat(89) + '@example.com', RULES)).toBe('err.emailLong'); // 101 位
    expect(emailError('  Mix@Example.com ', RULES)).toBe('');
  });
  it('规则没读到时只查必填和格式（提交时后端照样校验）', () => {
    expect(emailError('x'.repeat(200) + '@example.com', null)).toBe('');
  });
});

describe('密码规则（F04.9）', () => {
  it('6 / 20 位边界、空格、汉字、符号、区分大小写', () => {
    expect(passwordError('', RULES)).toBe('err.pwRequired');
    expect(passwordError('Ab1!x', RULES)).toBe('err.pwLength');
    expect(passwordError('Ab1!x9', RULES)).toBe('');
    expect(passwordError('A'.repeat(20), RULES)).toBe('');
    expect(passwordError('A'.repeat(21), RULES)).toBe('err.pwLength');
    expect(passwordError('abc 123', RULES)).toBe('err.pwChars');
    expect(passwordError('abc密码123', RULES)).toBe('err.pwChars');
    expect(passwordError('abcdé12', RULES)).toBe('err.pwChars');
    expect(passwordError('~!@#$%^&*()_+-=', RULES)).toBe('');
  });
  it('字符不对时先提示字符（短且含空格也先说字符），与原型一致', () => {
    expect(passwordError('a b', RULES)).toBe('err.pwChars');
  });
});
