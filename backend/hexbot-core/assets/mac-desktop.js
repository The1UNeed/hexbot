// Hexbot's private stdio desktop tools. Like mac.js, run under the app or
// service that owns the Mac permissions. No listener or system-wide driver.
// Both callers check grants, the target app and Stop before sending input.
'use strict'
ObjC.import('AppKit')
ObjC.import('ApplicationServices')
ObjC.import('CoreGraphics')
ObjC.bindFunction('CGPreflightScreenCaptureAccess', ['bool', []])
ObjC.bindFunction('CGPreflightPostEventAccess', ['bool', []])
// JXA does not marshal JS arrays as UniChar pointers. Pass the bytes of
// an NSString in the Mac's native UTF-16 byte order.
ObjC.bindFunction('CGEventKeyboardSetUnicodeString', ['void', ['void *', 'unsigned long', 'void *']])

function text(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] }
}

function windows() {
  const front = $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier
  const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(17, 0)))
  // Include menus and overlays above the menu bar. The daemon checks every
  // owner under the point and refuses input if even one owner is unknown.
  return list.filter(w => w.kCGWindowLayer >= 0 && w.kCGWindowAlpha > 0).map(w => {
    const b = w.kCGWindowBounds
    return {
      app: w.kCGWindowOwnerName,
      title: w.kCGWindowName || '',
      focused: w.kCGWindowOwnerPID === front,
      position: [b.X, b.Y],
      size: [b.Width, b.Height]
    }
  })
}

// Newer Macs can return no image from Quartz even with access granted.
// Use the system tool for the same main display and remove its private file
// as soon as the bitmap is in memory.
function captureMainDisplay() {
  const files = $.NSFileManager.defaultManager
  const dir = $.NSTemporaryDirectory().js + $.NSUUID.UUID.UUIDString.js
  if (!files.createDirectoryAtPathWithIntermediateDirectoriesAttributesError(
    dir, false, $({ NSFilePosixPermissions: 0o700 }), null
  )) throw Error('Hexbot could not create a private capture folder.')
  try {
    const path = dir + '/display.png'
    const task = $.NSTask.alloc.init
    task.launchPath = '/usr/sbin/screencapture'
    task.arguments = ['-x', '-m', '-t', 'png', path]
    task.launch
    task.waitUntilExit
    if (task.terminationStatus !== 0) throw Error('Hexbot could not capture this display.')
    return $.NSBitmapImageRep.imageRepWithData($.NSData.dataWithContentsOfFile(path)).CGImage
  } finally {
    files.removeItemAtPathError(dir, null)
  }
}

function screenshot(display, width, height) {
  let image = typeof $.CGDisplayCreateImage === 'function' && $.CGDisplayCreateImage(display)
  if (!image || !$.CGImageGetWidth(image)) image = captureMainDisplay()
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
  const display = $.CGMainDisplayID()
  const size = $.CGDisplayBounds(display).size
  if (tool === 'computer_get_screen_size') return text(size)
  if (!$.CGPreflightScreenCaptureAccess())
    throw Error('Allow Hexbot in Screen Recording on this Mac.')
  if (tool === 'computer_window_list') return text({ windows: windows() })

  // machines.rs uses this same width ratio to check the app at every point.
  const width = Math.min(1200, size.width)
  const scale = size.width / width
  const height = Math.round(size.height / scale)
  if (tool === 'computer_screenshot') return screenshot(display, width, height)
  if (!$.CGPreflightPostEventAccess())
    throw Error('Allow Hexbot in Accessibility on this Mac.')

  function point(x, y) {
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= width || y >= height)
      throw Error('Choose a point on the captured display.')
    return $.CGPointMake(x * scale, y * scale)
  }
  function mouse(type, at, button = 0, count = 1) {
    const event = $.CGEventCreateMouseEvent(null, type, at, button)
    $.CGEventSetIntegerValueField(event, $.kCGMouseEventClickState, count)
    post(event)
  }

  switch (tool) {
    case 'computer_move_cursor':
      mouse($.kCGEventMouseMoved, point(args.x, args.y))
      break
    case 'computer_click':
    case 'computer_double_click': {
      const at = point(args.x, args.y)
      const button = args.button === 'right' ? 1 : args.button === 'middle' ? 2 : 0
      const down = [$.kCGEventLeftMouseDown, $.kCGEventRightMouseDown, $.kCGEventOtherMouseDown][button]
      const up = [$.kCGEventLeftMouseUp, $.kCGEventRightMouseUp, $.kCGEventOtherMouseUp][button]
      for (let i = 1; i <= (tool === 'computer_double_click' ? 2 : 1); i++) {
        mouse(down, at, button, i)
        mouse(up, at, button, i)
      }
      break
    }
    case 'computer_drag': {
      const start = point(args.start_x, args.start_y)
      const end = point(args.end_x, args.end_y)
      mouse($.kCGEventLeftMouseDown, start)
      mouse($.kCGEventLeftMouseDragged, end)
      mouse($.kCGEventLeftMouseUp, end)
      break
    }
    case 'computer_scroll': {
      const { direction, amount } = args
      const dy = direction === 'up' ? amount : direction === 'down' ? -amount : 0
      const dx = direction === 'left' ? amount : direction === 'right' ? -amount : 0
      if (!dx && !dy) throw Error('Choose a scroll direction.')
      post($.CGEventCreateScrollWheelEvent2(null, $.kCGScrollEventUnitLine, 2, dy, dx, 0))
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
      break
    }
    case 'computer_key':
    case 'computer_hotkey':
      key(args.keys || args.key, false)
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
      serverInfo: { name: 'Hexbot', version: '1' }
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
