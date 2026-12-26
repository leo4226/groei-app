// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { adminPanel } from '../api/client'
import AdminPage from './AdminPage'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const user = (id: number, name: string) => ({
  id, name, email: `${name}@example.com`, is_admin: false, created_at: '2026-06-01T00:00:00Z',
  household_id: 7, household_name: 'Balcony', plant_count: 2, map_count: 1, last_activity: null,
})
let root: Root
let host: HTMLElement
const button = (text: string) =>
  [...host.querySelectorAll('button')].find(b => b.textContent?.includes(text))!
const click = (el: HTMLElement) => act(async () => { el.click() })

beforeEach(async () => {
  localStorage.setItem('floreren-token', 'x')
  vi.spyOn(adminPanel, 'me').mockResolvedValue({ email: 'admin@example.com' })
  vi.spyOn(adminPanel, 'users').mockResolvedValue({ rows: [user(1, 'Anna'), user(2, 'Bob')], total: 80 } as never)
  vi.spyOn(adminPanel, 'household').mockResolvedValue({
    id: 7, name: 'Balcony', created_at: '2026-06-01T00:00:00Z', accounts: [], maps: [], plants: [], care_log: [],
  } as never)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  await act(async () => {
    root.render(createElement(MemoryRouter, { initialEntries: ['/admin?section=users'] }, createElement(AdminPage)))
  })
})
afterEach(() => { act(() => root.unmount()); host.remove(); localStorage.clear(); vi.restoreAllMocks() })

it('opens a household and comes back to the list', async () => {
  await click(button('Balcony'))
  expect(adminPanel.household).toHaveBeenCalledWith(7)
  expect(host.textContent).not.toContain('Anna')
  await click([...host.querySelectorAll<HTMLButtonElement>('main button')][0])
  expect(host.textContent).toContain('Anna')
})

it('forgets the selection when the page changes, so nothing unseen is deleted', async () => {
  await click(host.querySelectorAll<HTMLInputElement>('tbody input[type=checkbox]')[1])
  expect(host.textContent).toContain('Delete selected (1)')
  await click(button('Next'))
  expect(host.textContent).not.toContain('Delete selected')
})
