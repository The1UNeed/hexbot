import type { MenuItemConstructorOptions } from 'electron'
import { describe, expect, it, vi } from 'vitest'

import {
  MAX_ZOOM_LEVEL,
  MIN_ZOOM_LEVEL,
  applicationMenuTemplate,
  nextZoomLevel,
  savedZoomLevel
} from './application-menu'

const actions = () => ({
  checkForUpdates: vi.fn(),
  openSettings: vi.fn(),
  quit: vi.fn(),
  zoom: vi.fn()
})
const viewItems = (menu: MenuItemConstructorOptions[]) =>
  menu.find(item => item.label === 'View')!.submenu as MenuItemConstructorOptions[]

describe('applicationMenuTemplate', () => {
  it.each(['win32', 'linux'] as const)('offers File > Quit without a tray on %s', platform => {
    const menuActions = actions()
    const menu = applicationMenuTemplate(menuActions, 'Hexbot', platform)
    expect(menu[0]!.label).toBe('File')
    const items = menu[0]!.submenu as MenuItemConstructorOptions[]
    expect(items.find(item => item.role === 'quit')!.click).toBe(menuActions.quit)
  })

  it.each(['win32', 'linux'] as const)(
    'keeps reload, developer tools and full screen as native roles on %s',
    platform => {
      const menu = applicationMenuTemplate(actions(), 'Hexbot', platform)
      const roles = viewItems(menu).flatMap(item => (item.role ? [item.role] : []))
      // Electron supplies Ctrl+R, Ctrl+Shift+R, Ctrl+Shift+I and F11 from these roles.
      expect(roles).toEqual(['reload', 'forceReload', 'toggleDevTools', 'togglefullscreen'])
      expect(menu.map(item => item.label ?? item.role)).toEqual([
        'File',
        'editMenu',
        'View',
        'windowMenu'
      ])
    }
  )

  it.each(['darwin', 'win32', 'linux'] as const)(
    'zooms with the browser shortcuts on %s',
    platform => {
      const menuActions = actions()
      const items = viewItems(applicationMenuTemplate(menuActions, 'Hexbot', platform))
      const shortcuts = items.flatMap(item =>
        item.accelerator ? [[item.accelerator, item.visible !== false]] : []
      )
      expect(shortcuts).toEqual([
        ['CommandOrControl+0', true],
        ['CommandOrControl+Plus', true],
        ['CommandOrControl+=', false],
        ['CommandOrControl+numadd', false],
        ['CommandOrControl+-', true],
        ['CommandOrControl+numsub', false]
      ])
      for (const item of items)
        if (item.accelerator) item.click!({} as never, undefined, {} as never)
      expect(menuActions.zoom.mock.calls.map(call => call[0])).toEqual([
        'reset',
        'in',
        'in',
        'in',
        'out',
        'out'
      ])
    }
  )

  it('has the native macOS application, edit and window menus, and a View menu for zoom', () => {
    const template = applicationMenuTemplate(actions(), 'Hexbot', 'darwin')
    expect(template.map(item => item.label ?? item.role)).toEqual([
      'Hexbot',
      'editMenu',
      'View',
      'windowMenu'
    ])
    expect(JSON.parse(JSON.stringify(template[0]))).toMatchInlineSnapshot(`
      {
        "label": "Hexbot",
        "submenu": [
          {
            "role": "about",
          },
          {
            "type": "separator",
          },
          {
            "accelerator": "CommandOrControl+,",
            "label": "Settings…",
          },
          {
            "label": "Check for Updates…",
          },
          {
            "type": "separator",
          },
          {
            "role": "quit",
          },
        ],
      }
    `)
    // Page zoom only: no reload, developer tools or full screen on macOS, as before.
    expect(viewItems(template).map(item => item.label ?? item.role ?? item.type)).toEqual([
      'Actual Size',
      'Zoom In',
      'Zoom In',
      'Zoom In',
      'Zoom Out',
      'Zoom Out'
    ])
  })
})

describe('zoom levels', () => {
  it('steps by half a level and stops at the limits', () => {
    expect(nextZoomLevel(0, 'in')).toBe(0.5)
    expect(nextZoomLevel(0.5, 'out')).toBe(0)
    expect(nextZoomLevel(2.5, 'reset')).toBe(0)
    expect(nextZoomLevel(MAX_ZOOM_LEVEL, 'in')).toBe(MAX_ZOOM_LEVEL)
    expect(nextZoomLevel(MIN_ZOOM_LEVEL, 'out')).toBe(MIN_ZOOM_LEVEL)
  })

  it('reads a saved level back, falling back to actual size', () => {
    expect(savedZoomLevel(1.5)).toBe(1.5)
    expect(savedZoomLevel(1.3)).toBe(1.5)
    expect(savedZoomLevel(40)).toBe(MAX_ZOOM_LEVEL)
    expect(savedZoomLevel(-40)).toBe(MIN_ZOOM_LEVEL)
    for (const broken of [undefined, null, '2', Number.NaN, Number.POSITIVE_INFINITY])
      expect(savedZoomLevel(broken)).toBe(0)
  })
})
