import { describe, expect, it } from 'vitest';
import { isLinkedInUrl } from '../lib/linkedin-url';

describe('LinkedIn URL validation', () => {
  it.each(['https://linkedin.com/in/example', 'https://www.linkedin.com/in/example', 'https://uk.linkedin.com/in/example', 'https://LINKEDIN.COM/in/example'])(
    'accepts a legitimate LinkedIn URL: %s', (url) => expect(isLinkedInUrl(url)).toBe(true),
  );
  it.each(['https://linkedin.com.attacker.test', 'https://notlinkedin.com', 'https://attacker.test/linkedin.com',
    'https://attacker.test/?next=linkedin.com', 'https://linkedin.com@attacker.test', 'https://attacker@linkedin.com',
    'javascript:alert("linkedin.com")', '//linkedin.com/in/example', 'https://linkedin%2ecom.attacker.test', 'not a URL'])(
    'rejects a misleading or unsafe URL: %s', (url) => expect(isLinkedInUrl(url)).toBe(false),
  );
});
