// Hexbot Computer Use runs these private stdio tools in its own Mac app.
// No listener or system-wide driver.
// Both callers check grants, the target app and Stop before sending input.
'use strict'
ObjC.import('AppKit')
ObjC.import('ApplicationServices')
ObjC.import('CoreGraphics')
ObjC.import('QuartzCore')
ObjC.bindFunction('CGPreflightScreenCaptureAccess', ['bool', []])
ObjC.bindFunction('CGPreflightPostEventAccess', ['bool', []])
// JXA does not marshal JS arrays as UniChar pointers. Pass the bytes of
// an NSString in the Mac's native UTF-16 byte order.
ObjC.bindFunction('CGEventKeyboardSetUnicodeString', ['void', ['void *', 'unsigned long', 'void *']])

function text(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] }
}

// The same arrow and face as the Computer tab. A non-activating panel
// leaves the user's pointer alone, including while a covered app is used.
let pointer = null

function cursorImage(face) {
  // The build embeds these tables from face-geometry.ts. Never interpolate
  // data supplied by an app into SVG.
  const shape = AVATAR_SHAPES.find(s => s.id === face.shape) || AVATAR_SHAPES[0]
  const palette = AVATAR_COLORS.find(c => c.id === face.color) || AVATAR_COLORS.find(c => c.id === 'blue')
  const color = palette.value
  const eyes = [-14.5, 14.5].map(x =>
    '<rect x="' + (x-5.85) + '" y="-13.5" width="11.7" height="27" rx="5.85"/>').join('')
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 72 72">' +
    '<path transform="translate(8 8) scale(1.25)" fill="' + color + '" stroke="white" stroke-width="2" stroke-linejoin="round" d="M4.5 3.2 20.4 10a.9.9 0 0 1-.1 1.7l-6.6 1.9-2 6.5a.9.9 0 0 1-1.7.1L3.2 4.5a.9.9 0 0 1 1.3-1.3Z"/>' +
    '<g transform="translate(31 31) scale(.31)"><path stroke="white" stroke-width="6" fill="' + color + '" d="' + shape.path + '"/>' +
    '<g transform="translate(50 ' + shape.ball.cy + ') scale(' + shape.ball.r/45 + ')" fill="' + (palette.eyes || '#fff') + '">' +
    eyes + '</g></g></svg>'
  const image = $.NSImage.alloc.initWithData($(svg).dataUsingEncoding($.NSUTF8StringEncoding))
  image.size = $.NSMakeSize(72, 72)
  if (typeof face.png === 'string' && /^iVBORw0KGgo[A-Za-z0-9+/=]{1,40000}$/.test(face.png)) {
    const bytes = $.NSData.alloc.initWithBase64EncodedStringOptions(face.png, 0)
    const photo = $.NSImage.alloc.initWithData(bytes)
    if (photo && photo.isValid) {
      image.lockFocus
      const frame = $.NSMakeRect(32, 11, 29, 29)
      $.NSBezierPath.bezierPathWithOvalInRect(frame).addClip
      photo.drawInRect(frame)
      image.unlockFocus
    }
  }
  return image
}

function makePointer() {
  $.NSApplication.sharedApplication
  const frame = $.NSMakeRect(0, 0, 72, 72)
  const panel = $.NSPanel.alloc.initWithContentRectStyleMaskBackingDefer(
    frame, $.NSWindowStyleMaskNonactivatingPanel, $.NSBackingStoreBuffered, false)
  panel.opaque = false
  panel.animationBehavior = $.NSWindowAnimationBehaviorNone
  panel.backgroundColor = $.NSColor.clearColor
  panel.ignoresMouseEvents = true
  panel.hidesOnDeactivate = false
  panel.hasShadow = true
  panel.level = $.NSStatusWindowLevel
  panel.collectionBehavior = $.NSWindowCollectionBehaviorCanJoinAllSpaces | $.NSWindowCollectionBehaviorFullScreenAuxiliary
  const view = $.NSImageView.alloc.initWithFrame(frame)
  panel.contentView = view
  return { panel, view, reduced: $.NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion }
}

function drawPointer(now) {
  const { panel, view, start, end, since, reduced, click } = pointer
  const age = now - since
  const t = reduced ? 1 : 1 - Math.pow(1 - Math.min(1, age / 230), 3)
  const x = start.x + (end.x - start.x) * t
  const y = start.y + (end.y - start.y) * t
  panel.setFrameTopLeftPoint($.NSMakePoint(x - 12, $.CGDisplayBounds($.CGMainDisplayID()).size.height - y + 12))
  const press = !reduced && click && age > 220 && age < 440 ? Math.sin((age-220) * Math.PI/220) * 10 : 0
  view.setFrame($.NSMakeRect(press/6, press*5/6, 72-press, 72-press))
  panel.alphaValue = Math.min(1, Math.max(0, (2800-age)/250))
  if (age >= 2800) panel.orderOut(null)
  else if (!panel.isVisible) panel.orderFrontRegardless
  // The stdio worker has no AppKit event loop of its own.
  panel.displayIfNeeded
  $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.001))
}

function aim(face, at, click = false, immediate = false) {
  if (!face) return
  // A drawing failure must never replay an action or interrupt a drag.
  try {
    if (!pointer) pointer = makePointer()
    const id = JSON.stringify(face)
    const now = Date.now()
    const recent = pointer.id === id && now - pointer.since < 2800
    if (pointer.id !== id) {
      pointer.view.image = cursorImage(face)
      pointer.id = id
    }
    const end = at || (recent && pointer.end) || $.CGEventGetLocation($.CGEventCreate(null))
    const start = !immediate && recent ? pointer.end : end
    Object.assign(pointer, { start, end, since: now, click })
    drawPointer(now)
  } catch (_) {
    if (pointer) pointer.panel.orderOut(null)
    pointer = null
  }
}

// Keep answering stdio during motion. pollfd for stdin, POLLIN, revents.
// Once idle, go back to the original blocking read with no wakeups.
ObjC.bindFunction('poll', ['int', ['void *', 'unsigned int', 'int']])
function animateUntilInput() {
  if (!pointer || !pointer.panel.isVisible) return
  const fd = $('\u0000\u0000\u0001\u0000').dataUsingEncoding($.NSUTF16LittleEndianStringEncoding).mutableCopy
  while (pointer.panel.isVisible) {
    const age = Date.now() - pointer.since
    const delay = age < 450 || age >= 2550 ? 16 : 2550 - age
    if ($.poll(fd.mutableBytes, 1, delay) !== 0) break
    drawPointer(Date.now())
  }
}

function displays() {
  return $.NSScreen.screens.js.map(screen => {
    const display_id = screen.deviceDescription.objectForKey('NSScreenNumber').js
    const { origin, size } = $.CGDisplayBounds(display_id)
    return {
      display_id, name: screen.localizedName.js, main: display_id === $.CGMainDisplayID(),
      position: [origin.x, origin.y], size: [size.width, size.height]
    }
  })
}

function windows() {
  const front = $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier
  const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(17, 0)))
  // Keep menus and overlays for the daemon's point checks. Only regular
  // windows get a target ID. Exclude only our own click-through panel.
  return list.filter(w => w.kCGWindowLayer >= 0 && w.kCGWindowAlpha > 0 &&
    (!pointer || w.kCGWindowNumber !== Number(pointer.panel.windowNumber))).map(w => {
    const b = w.kCGWindowBounds
    return {
      window_id: w.kCGWindowLayer === 0 ? w.kCGWindowNumber : undefined,
      pid: w.kCGWindowOwnerPID,
      app: w.kCGWindowOwnerName,
      title: w.kCGWindowName || '',
      focused: w.kCGWindowOwnerPID === front,
      position: [b.X, b.Y],
      size: [b.Width, b.Height]
    }
  })
}

function targetOf(args) {
  const window = Number.isInteger(args.window_id) && args.window_id > 0
  const display = Number.isInteger(args.display_id) && args.display_id > 0
  if (window === display) throw Error('Choose one Mac window or display.')
  const target = window ? windows().find(w => w.window_id === args.window_id)
    : displays().find(d => d.display_id === args.display_id)
  if (!target || target.size.some(n => n <= 0))
    throw Error('That window or display is gone. List windows again.')
  return target
}

function verifyTarget(actual, expected) {
  // A change of focus is fine. A different window, title or coordinate
  // space requires another screenshot and the daemon's app checks.
  for (const key of ['window_id', 'pid', 'app', 'title', 'display_id', 'size', 'position']) {
    if (!expected || JSON.stringify(actual[key]) !== JSON.stringify(expected[key]))
      throw Error('The target changed. Take another screenshot.')
  }
}

// Only the helper keeps the window stack or Accessibility references.
// Starting a new worker invalidates the old screenshot.
let captured = null

// Check the exact list used for app approvals and check again before input.
function checkedWindows(...points) {
  const current = windows()
  for (const at of points) {
    const stack = list => list.filter(w => {
      const [x, y] = w.position
      return at.x >= x && at.y >= y && at.x < x + w.size[0] && at.y < y + w.size[1]
    }).map(w => [w.window_id, w.pid, w.app, w.title, w.position, w.size])
    if (JSON.stringify(stack(captured.windows)) !== JSON.stringify(stack(current)))
      throw Error('The window at this point changed. Take another display screenshot.')
  }
  return current
}

function attribute(element, name) {
  const result = Ref()
  if ($.AXUIElementCopyAttributeValue(element, $(name), result) !== 0) return null
  return ObjC.castRefToObject(result[0])
}

// Both CGPoint and CGSize hold two doubles. Give AXValueGetValue a real
// output buffer (a JXA Ref only has room for one pointer).
function pair(element, name, type) {
  const value = attribute(element, name)
  const buffer = $.NSMutableData.dataWithLength(16)
  if (!value || !$.AXValueGetValue(value, type, buffer.mutableBytes)) return null
  const point = $.NSValue.valueWithBytesObjCType(buffer.bytes, '{CGPoint=dd}').pointValue
  return [point.x, point.y]
}

function axWindow(target) {
  const app = $.AXUIElementCreateApplication(target.pid)
  const list = attribute(app, 'AXWindows')
  const same = (a, b) => a && a.every((n, i) => Math.abs(n - b[i]) < 1)
  const matches = (list ? list.js : []).filter(w =>
    same(pair(w, 'AXPosition', 1), target.position) && same(pair(w, 'AXSize', 2), target.size))
  const title = matches.length === 1 && attribute(matches[0], 'AXTitle')?.js
  if (matches.length !== 1 || (title && target.title && title !== target.title))
    throw Error('Cannot identify this window through Accessibility. Choose a distinct, visible window.')
  return matches[0]
}

function controlState(c) {
  return JSON.stringify([attribute(c, 'AXRole')?.js, attribute(c, 'AXIdentifier')?.js,
    attribute(c, 'AXTitle')?.js, pair(c, 'AXPosition', 1), pair(c, 'AXSize', 2)])
}

// Controls may be replaced without moving or renaming their window.
// Keep the same traversal bound as hit testing. Never read field values.
function snapshotControls(target) {
  const controls = []
  if (!$.CGPreflightPostEventAccess()) return controls
  try {
    const queue = [axWindow(target)]
    for (let i = 0; i < queue.length && i < 600; i++) {
      const c = queue[i]
      if (i) controls.push({ element: c, state: controlState(c) })
      const children = attribute(c, 'AXChildren')
      if (children && queue.length + children.count <= 600) queue.push(...children.js)
    }
  } catch (_) {
    // A window can still be captured even when it cannot take input.
    return []
  }
  return controls
}

// A desktop hit test could find a completely different app. Walk only the
// selected window, declining ambiguous or inaccessible controls.
function controlPath(win, at) {
  const path = [win]
  let budget = 600
  while (path.length < 40) {
    const children = attribute(path[path.length - 1], 'AXChildren')
    if (!children) break
    if ((budget -= children.count) < 0) throw Error('Too many controls. Bring the window forward first.')
    const matches = children.js.filter(child => {
      const p = pair(child, 'AXPosition', 1), s = pair(child, 'AXSize', 2)
      return p && s && at.x >= p[0] && at.y >= p[1] && at.x < p[0]+s[0] && at.y < p[1]+s[1]
    })
    if (!matches.length) break
    if (matches.length !== 1) throw Error('Several controls overlap. Bring the window forward first.')
    path.push(matches[0])
  }
  return path.slice(1).reverse()
}

// Some AppKit scroll views advertise a page action but reject it.
// Prefer their own scrollbar when the visible page and content sizes are known.
function scrollPage(controls, area, direction, check) {
  const index = controls.indexOf(area)
  if (index < 1 || attribute(area, 'AXRole')?.js !== 'AXScrollArea') return false
  const axis = direction === 'up' || direction === 'down' ? 1 : 0
  const bar = attribute(area, axis ? 'AXVerticalScrollBar' : 'AXHorizontalScrollBar')
  if (!bar || attribute(bar, 'AXRole')?.js !== 'AXScrollBar') return false
  const value = attribute(bar, 'AXValue')?.js
  const page = pair(area, 'AXSize', 2)?.[axis]
  const content = pair(controls[index - 1], 'AXSize', 2)?.[axis]
  if (!Number.isFinite(value) || value < 0 || value > 1 || !(content > page && page > 0)) return false
  const sign = direction === 'up' || direction === 'left' ? -1 : 1
  const next = Math.max(0, Math.min(1, value + sign * page / (content - page)))
  check(area)
  if ($.AXUIElementSetAttributeValue(bar, $('AXValue'), $(next)) !== 0)
    throw Error('This window cannot scroll in the background.')
  return true
}

function windowAction(target, args, point) {
  const win = axWindow(target)
  const start = $.CGPointMake(target.position[0] + target.size[0] / 2, target.position[1] + 16)
  const check = control => {
    if (control) {
      const old = captured.controls.find(c => $.CFEqual(c.element, control))
      if (!old || old.state !== controlState(control))
        throw Error('The control changed. Take another window screenshot.')
    }
    verifyTarget(targetOf(args), target)
  }
  if (args.action === 'raise_window') {
    check()
    if ($.AXUIElementPerformAction(win, $('AXRaise')) !== 0)
      throw Error('This app cannot bring that window forward.')
    const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(target.pid)
    if (!app.activateWithOptions($.NSApplicationActivateIgnoringOtherApps))
      throw Error('The window was raised but the app could not activate.')
    aim(args.cursor, start, true)
    return
  }
  if (args.action === 'move_window') {
    const { x, y } = args
    if (!Number.isInteger(x) || !Number.isInteger(y) || !displays().some(d =>
      x >= d.position[0] && x + Math.min(target.size[0], 80) <= d.position[0]+d.size[0] &&
      y >= d.position[1] && y + 32 <= d.position[1]+d.size[1]))
      throw Error('Keep the top left of the window on a display.')
    const buffer = $.NSMutableData.dataWithLength(16)
    $.NSValue.valueWithPoint($.NSMakePoint(x,y)).getValueSize(buffer.mutableBytes, 16)
    check()
    if ($.AXUIElementSetAttributeValue(win, $('AXPosition'), ObjC.castRefToObject($.AXValueCreate(1, buffer.mutableBytes))) !== 0)
      throw Error('This app cannot move that window.')
    aim(args.cursor, start)
    aim(args.cursor, $.CGPointMake(x + target.size[0] / 2, y + 16))
    return
  }
  const at = point(args.x, args.y)
  const controls = controlPath(win, at)
  const unsupported = 'This control does not support that background action. Use raise_window and check the display before acting.'
  if (args.action === 'type') {
    if (typeof args.text !== 'string' || /[\r\n]/.test(args.text)) throw Error('Expected one line of text.')
    const field = controls.find(c => ['AXTextField', 'AXTextArea', 'AXComboBox'].includes(attribute(c, 'AXRole')?.js))
    check(field)
    if (!field || attribute(field, 'AXSubrole')?.js === 'AXSecureTextField' ||
        $.AXUIElementSetAttributeValue(field, $('AXSelectedText'), $(args.text)) !== 0)
      throw Error(unsupported)
  } else {
    const scroll = { up:'AXScrollUpByPage', down:'AXScrollDownByPage', left:'AXScrollLeftByPage', right:'AXScrollRightByPage' }
    const action = args.action === 'click' ? 'AXPress' : args.action === 'scroll' && scroll[args.direction]
    if (typeof action !== 'string') throw Error(unsupported)
    const control = controls.find(c => {
      const names = Ref()
      return $.AXUIElementCopyActionNames(c, names) === 0 &&
        ObjC.deepUnwrap(ObjC.castRefToObject(names[0])).includes(action)
    })
    if (!control) throw Error(unsupported)
    if (args.action !== 'scroll' || !scrollPage(controls, control, args.direction, check)) {
      check(control)
      if ($.AXUIElementPerformAction(control, $(action)) !== 0) throw Error(unsupported)
    }
  }
  aim(args.cursor, at, args.action === 'click')
}

// Newer Macs can return no image from Quartz even with access granted.
// Use the system tool for the selected target and remove its private file
// as soon as the bitmap is in memory.
function capture(target) {
  const files = $.NSFileManager.defaultManager
  const dir = $.NSTemporaryDirectory().js + $.NSUUID.UUID.UUIDString.js
  if (!files.createDirectoryAtPathWithIntermediateDirectoriesAttributesError(
    dir, false, $({ NSFilePosixPermissions: 0o700 }), null
  )) throw Error('Hexbot could not create a private capture folder.')
  try {
    const path = dir + '/display.png'
    const task = $.NSTask.alloc.init
    task.launchPath = '/usr/sbin/screencapture'
    const selection = target.window_id ? ['-o', '-a', '-l' + target.window_id]
      : target.main ? ['-m'] : ['-R' + target.position.concat(target.size).join(',')]
    task.arguments = ['-x', ...selection, '-t', 'png', path]
    task.launch
    task.waitUntilExit
    if (task.terminationStatus !== 0) throw Error('Hexbot could not capture this window or display.')
    return $.NSBitmapImageRep.imageRepWithData($.NSData.dataWithContentsOfFile(path)).CGImage
  } finally {
    files.removeItemAtPathError(dir, null)
  }
}

function screenshot(target, width, height) {
  let image = target.display_id && typeof $.CGDisplayCreateImage === 'function' && $.CGDisplayCreateImage(target.display_id)
  if (!image || !$.CGImageGetWidth(image)) image = capture(target)
  const context = $.CGBitmapContextCreate(null, width, height, 8, 0, $.CGColorSpaceCreateDeviceRGB(), 1)
  $.CGContextDrawImage(context, $.CGRectMake(0, 0, width, height), image)
  const rep = $.NSBitmapImageRep.alloc.initWithCGImage($.CGBitmapContextCreateImage(context))
  const png = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}))
  return { content: [{ type: 'image', mimeType: 'image/png', data: png.base64EncodedStringWithOptions(0).js }] }
}

// Virtual key codes from Carbon/Events.h. Unknown keys never become text.
const codes = {
  a:0,s:1,d:2,f:3,h:4,g:5,z:6,x:7,c:8,v:9,b:11,q:12,w:13,e:14,r:15,y:16,t:17,
  1:18,2:19,3:20,4:21,6:22,5:23,'=':24,9:25,7:26,'-':27,8:28,0:29,']':30,o:31,
  u:32,'[':33,i:34,p:35,enter:36,return:36,l:37,j:38,"'":39,k:40,';':41,'\\':42,
  ',':43,'/':44,n:45,m:46,'.':47,tab:48,space:49,'`':50,backspace:51,esc:53,escape:53,
  home:115,pageup:116,delete:117,end:119,pagedown:121,left:123,right:124,down:125,up:126,
  f1:122,f2:120,f3:99,f4:118,f5:96,f6:97,f7:98,f8:100,f9:101,f10:109,f11:103,f12:111
}
const modifiers = { shift:1<<17, ctrl:1<<18, control:1<<18, alt:1<<19, option:1<<19, cmd:1<<20, command:1<<20 }

function post(event) {
  $.CGEventPost($.kCGHIDEventTap, event)
}

function keyEvent(code, flags, down, text) {
  const event = $.CGEventCreateKeyboardEvent(null, code, down)
  $.CGEventSetFlags(event, flags)
  if (text) {
    const data = $(text).dataUsingEncoding($.NSUTF16LittleEndianStringEncoding)
    $.CGEventKeyboardSetUnicodeString(event, text.length, data.bytes)
  }
  return event
}

function key(value, literal) {
  let flags = 0, code = 0
  if (!literal) {
    const parts = value.toLowerCase().split('+').map(k => k.trim())
    code = codes[parts.pop()]
    if (typeof code !== 'number') throw Error('Unsupported Mac key.')
    for (const part of parts) {
      if (typeof modifiers[part] !== 'number') throw Error('Unsupported Mac modifier.')
      flags |= modifiers[part]
    }
  }
  for (const down of [true, false]) {
    post(keyEvent(code, flags, down, literal ? value : null))
  }
}

function call(tool, args) {
  if (tool === 'computer_get_screen_size') return text($.CGDisplayBounds($.CGMainDisplayID()).size)
  if (!$.CGPreflightScreenCaptureAccess())
    throw Error('Allow Hexbot Computer Use in Screen Recording on this Mac.')
  if (tool === 'computer_window_list') return text({ windows: windows(), displays: displays() })

  const targeted = tool === 'computer_target'
  const target = targeted ? targetOf(args) : displays().find(d => d.main)
  if (!target) throw Error('No display available.')
  const width = Math.min(1200, target.size[0])
  const scale = target.size[0] / width
  const height = Math.round(target.size[1] / scale)
  if (tool === 'computer_screenshot' || (targeted && args.action === 'screenshot')) {
    // Window captures exclude the panel already. Hide it for display
    // captures, then finish the animation even with capture_after.
    const hide = target.display_id && pointer && pointer.panel.isVisible
    if (hide) {
      pointer.panel.orderOut(null)
      // Commit the hide before reading the display in this same run loop.
      $.CATransaction.flush
    }
    captured = null
    try {
      const snapshot = targeted && (target.window_id
        ? { controls: snapshotControls(target) } : { windows: windows() })
      const result = screenshot(target, width, height)
      if (targeted) {
        verifyTarget(targetOf(args), target)
        captured = { ...snapshot, id: $.NSUUID.UUID.UUIDString.js }
        result.target = { ...target, capture_id: captured.id }
      }
      return result
    } finally {
      if (hide) drawPointer(Date.now())
    }
  }
  if (!$.CGPreflightPostEventAccess())
    throw Error('Allow Hexbot Computer Use in Accessibility on this Mac.')

  function point(x, y) {
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= width || y >= height)
      throw Error('Choose a point on the captured window or display.')
    return $.CGPointMake(target.position[0] + x * scale, target.position[1] + y * scale)
  }
  if (targeted) {
    verifyTarget(target, args.expected)
    if (!captured || captured.id !== args.expected.capture_id)
      throw Error('Take another screenshot of this window or display.')
    if (target.window_id) {
      windowAction(target, args, point)
      return text({ ok: true })
    }
    if (args.action === 'check') {
      const list = args.start_x === undefined
        ? checkedWindows(point(args.x, args.y))
        : checkedWindows(point(args.start_x, args.start_y), point(args.end_x, args.end_y))
      return text({ windows: list, displays: [target] })
    }
    tool = { click:'computer_click', double_click:'computer_double_click', right_click:'computer_click',
      middle_click:'computer_click', move:'computer_move_cursor', drag:'computer_drag',
      scroll:'computer_scroll' }[args.action]
  }
  function mouse(type, at, button = 0, count = 1) {
    const event = $.CGEventCreateMouseEvent(null, type, at, button)
    $.CGEventSetIntegerValueField(event, $.kCGMouseEventClickState, count)
    post(event)
  }

  switch (tool) {
    case 'computer_move_cursor': {
      const at = point(args.x, args.y)
      mouse($.kCGEventMouseMoved, at)
      aim(args.cursor, at)
      break
    }
    case 'computer_click':
    case 'computer_double_click': {
      const at = point(args.x, args.y)
      const button = args.button === 'right' ? 1 : args.button === 'middle' ? 2 : 0
      const down = [$.kCGEventLeftMouseDown, $.kCGEventRightMouseDown, $.kCGEventOtherMouseDown][button]
      const up = [$.kCGEventLeftMouseUp, $.kCGEventRightMouseUp, $.kCGEventOtherMouseUp][button]
      if (targeted) checkedWindows(at)
      for (let i = 1; i <= (tool === 'computer_double_click' ? 2 : 1); i++) {
        mouse(down, at, button, i)
        mouse(up, at, button, i)
      }
      aim(args.cursor, at, true)
      break
    }
    case 'computer_drag': {
      const start = point(args.start_x, args.start_y)
      const end = point(args.end_x, args.end_y)
      aim(args.cursor, start)
      if (targeted) checkedWindows(start, end)
      let at = start
      const type = $.NSClassFromString('HexbotDrag')
      const guard = type.isNil() ? null : type
      if (guard) guard.beginDrag
      try {
        mouse($.kCGEventLeftMouseDown, start)
        // A single jump from down to up misses the drag threshold in many apps.
        for (let i = 1; i <= 18; i++) {
          $.NSThread.sleepForTimeInterval(0.012)
          if (guard && guard.cancelled) break
          at = $.CGPointMake(start.x + (end.x-start.x)*i/18, start.y + (end.y-start.y)*i/18)
          mouse($.kCGEventLeftMouseDragged, at)
          aim(args.cursor, at, false, true)
        }
      } finally {
        mouse($.kCGEventLeftMouseUp, at)
        if (guard) guard.endDrag
      }
      break
    }
    case 'computer_scroll': {
      const { direction, amount } = args
      const dy = direction === 'up' ? amount : direction === 'down' ? -amount : 0
      const dx = direction === 'left' ? amount : direction === 'right' ? -amount : 0
      if (!dx && !dy) throw Error('Choose a scroll direction.')
      const event = $.CGEventCreateScrollWheelEvent2(null, $.kCGScrollEventUnitLine, 2, dy, dx, 0)
      if (targeted) {
        const at = point(args.x, args.y)
        checkedWindows(at)
        $.CGEventSetLocation(event, at)
      }
      post(event)
      aim(args.cursor, $.CGEventGetLocation(event))
      break
    }
    case 'computer_type': {
      if (typeof args.text !== 'string' || /[\r\n]/.test(args.text)) throw Error('Expected one line of text.')
      // Quartz accepts at most twenty UTF-16 units in a keyboard event.
      let chunk = ''
      for (const char of args.text) {
        if (chunk.length + char.length > 20) {
          key(chunk, true)
          chunk = ''
        }
        chunk += char
      }
      if (chunk) key(chunk, true)
      aim(args.cursor)
      break
    }
    case 'computer_key':
    case 'computer_hotkey':
      key(args.keys || args.key, false)
      aim(args.cursor)
      break
    case 'computer_launch':
      if (!args.app || /[\/\r\n]/.test(args.app) || !$.NSWorkspace.sharedWorkspace.launchApplication(args.app))
        throw Error('Could not open that app.')
      break
    default:
      throw Error('Unknown desktop action.')
  }
  return text({ ok: true })
}

function reply(request) {
  const { id, method, params } = request
  if (id === undefined) return
  try {
    if (method === 'initialize') return { id, result: {
      protocolVersion: params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: 'Hexbot Computer Use', version: '1' }
    }}
    if (method !== 'tools/call') throw Error('Unknown desktop request.')
    return { id, result: call(params.name, params.arguments || {}) }
  } catch (error) {
    return { id, error: { code: -32000, message: error.message } }
  }
}

function run() {
  const input = $.NSFileHandle.fileHandleWithStandardInput
  const output = $.NSFileHandle.fileHandleWithStandardOutput
  const pending = $.NSMutableData.data
  const newline = $('\n').dataUsingEncoding($.NSUTF8StringEncoding)
  while (true) {
    animateUntilInput()
    const chunk = input.availableData
    if (!Number(chunk.length)) return
    pending.appendData(chunk)
    while (Number(pending.length)) {
      const line = pending.rangeOfDataOptionsRange(newline, 0, $.NSMakeRange(0, pending.length))
      if (!Number(line.length)) break
      const data = pending.subdataWithRange($.NSMakeRange(0, line.location))
      pending.replaceBytesInRangeWithBytesLength($.NSMakeRange(0, Number(line.location) + 1), null, 0)
      const response = reply(JSON.parse($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding).js))
      if (response) {
        const json = JSON.stringify({ jsonrpc: '2.0', ...response }) + '\n'
        output.writeData($(json).dataUsingEncoding($.NSUTF8StringEncoding))
      }
    }
  }
}
