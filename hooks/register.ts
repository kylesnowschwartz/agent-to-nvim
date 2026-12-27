import type { Register } from 'claude-code'
import { registerFileLinks } from './open-file-links'

export const register: Register = on => {
  registerFileLinks(on)
}
