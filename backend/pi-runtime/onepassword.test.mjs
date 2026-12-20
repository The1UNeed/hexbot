import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

const require = createRequire(import.meta.url)
const sdk = require('@1password/sdk')
const spec = require('../../apps/web/src/lib/onepassword.json')
const { execute, patch, read } = require('./onepassword.cjs')
const item = (type, extra = {}) => ({
  id: 'i',
  vaultId: 'v',
  category: spec[type][0],
  title: 'Example',
  fields: [],
  sections: [],
  notes: '',
  websites: [],
  files: [],
  tags: [],
  version: 1,
  updatedAt: new Date(),
  ...extra
})

test('the shared forms cover every category and use field types from the installed SDK', () => {
  assert.deepEqual(
    Object.values(spec)
      .map(([category]) => category)
      .sort(),
    Object.values(sdk.ItemCategory)
      .filter(c => c !== 'Unsupported')
      .sort()
  )
  for (const [type, [, , , fields]] of Object.entries(spec)) {
    const values = Object.fromEntries(fields.map(([key]) => [key, 'private value']))
    const record = patch(item(type), spec, { values, notes: 'private note' })
    assert.equal(read(record, spec).item.type, type)
    assert.doesNotMatch(JSON.stringify(read(record, spec)), /private/)
    assert.deepEqual(read(record, spec, true).values, values)
    for (const field of record.fields)
      assert.ok(Object.values(sdk.ItemFieldType).includes(field.fieldType))
  }
})

test('scope is checked before reading any items', async () => {
  const vault = { vaultType: sdk.VaultType.UserCreated, title: 'Hexbot', id: 'v' }
  const calls = []
  const connect = vaults =>
    execute(
      {
        vaults: { list: async () => vaults },
        items: { list: async id => calls.push(id) }
      },
      { op: 'connect' }
    )
  for (const vaults of [
    [],
    [vault, vault],
    [{ ...vault, title: 'Work' }],
    [{ ...vault, vaultType: sdk.VaultType.Personal }]
  ]) {
    assert.deepEqual(await connect(vaults), { error: 'scope' })
  }
  assert.deepEqual(calls, [])
  assert.deepEqual(await connect([vault]), { id: 'v' })
  assert.deepEqual(calls, ['v'])
})

test('lists contain labels only for secrets, even with misleading field IDs', () => {
  const records = [
    patch(item('login'), spec, { password: 'private', code: 'private' }),
    patch(item('identity'), spec, {
      fields: { email: 'private', name: 'private', passport: 'private' }
    }),
    patch(item('api_key'), spec, { key: 'private' }),
    patch(item('ssh_key'), spec, { private_key: 'private' }),
    item('secure_note', { notes: 'private' })
  ]
  for (const record of records) {
    for (const id of ['username', 'host', 'variable', 'url']) {
      record.fields.push({ id, fieldType: 'Concealed', value: 'private' })
    }
    assert.doesNotMatch(JSON.stringify(read(record, spec)), /"private"/)
    assert.match(JSON.stringify(read(record, spec, true)), /"private"/)
  }
  assert.equal(read(records[0], spec, true).code, undefined)
  assert.equal(read(records[1], spec, true).fields.passport, 'private')
  assert.equal(read(records[2], spec, true).key, 'private')
  assert.equal(read(records[3], spec, true).private_key, 'private')
})

test('edits preserve sections, additional sites, custom fields and one-time codes', async () => {
  const original = item('login', {
    sections: [{ title: 'Extra', id: 's' }],
    websites: [{ url: 'https://old', label: 'Web' }, { url: 'https://second' }],
    fields: [
      { id: 'password', fieldType: 'Concealed', value: 'private' },
      { id: 'custom', title: 'PIN', sectionId: 's', fieldType: 'Concealed', value: 'old' },
      { id: 'otp', fieldType: 'Totp', value: 'private', details: { content: { code: '123456' } } }
    ]
  })
  let saved
  const client = {
    items: { get: async () => structuredClone(original), put: async data => (saved = data) }
  }
  const save = version =>
    execute(client, {
      op: 'save',
      ids: ['i'],
      vaultId: 'v',
      spec,
      input: { type: 'login', version, url: 'https://new', values: { field_1: 'new' } }
    })
  assert.deepEqual(await save(0), { error: 'changed' })
  assert.equal(saved, undefined)
  const { item: row } = await save(1)
  assert.equal(row.details[0].label, 'Extra · PIN')
  assert.equal(saved.fields[1].value, 'new')
  assert.deepEqual(saved.fields[2], original.fields[2])
  assert.deepEqual(saved.sections, original.sections)
  assert.deepEqual(saved.websites, [
    { url: 'https://new', label: 'Web' },
    { url: 'https://second' }
  ])
  assert.equal(read(saved, spec, true).code.code, '123456')
  await assert.rejects(execute(client, { op: 'read', vaultId: 'other', ids: ['i'], spec }))
})

test('bulk reads exclude archives, keep requested order and fail on incomplete results', async () => {
  const active = Array.from({ length: 51 }, (_, i) => ({
    id: String(i),
    state: sdk.ItemState.Active
  }))
  const sizes = []
  const items = {
    list: async () => [...active, { id: 'old', state: sdk.ItemState.Archived }],
    getAll: async (_, ids) => {
      sizes.push(ids.length)
      return {
        individualResponses: ids.toReversed().map(id => ({ content: item('password', { id }) }))
      }
    }
  }
  const result = await execute({ items }, { op: 'list', vaultId: 'v', spec })
  assert.deepEqual(sizes, [50, 1])
  assert.deepEqual(
    result.map(r => r.item.id),
    active.map(r => 'op:v:' + r.id)
  )
  items.getAll = async () => ({ individualResponses: [{ error: {} }] })
  await assert.rejects(execute({ items }, { op: 'list', vaultId: 'v', spec }))
})

test('a document upload is binary and only a file request reads the contents', async () => {
  const data = Buffer.from([0, 1, 255, 2])
  const attrs = { id: 'file', name: 'test.dat', size: data.length }
  const document = item('document', { document: attrs })
  let reads = 0
  const client = {
    items: {
      create: async params => {
        assert.equal(params.category, sdk.ItemCategory.Document)
        assert.deepEqual(params.document.content, new Uint8Array(data))
        return document
      },
      get: async () => document,
      files: {
        read: async (vault, id, file) => {
          assert.deepEqual([vault, id, file], ['v', 'i', attrs])
          reads++
          return new Uint8Array(data)
        }
      }
    }
  }
  const input = {
    type: 'document',
    document: { name: attrs.name, base64: data.toString('base64') }
  }
  const created = await execute(client, { op: 'save', vaultId: 'v', ids: [], input, spec })
  assert.deepEqual(created.item.files, [attrs])
  assert.doesNotMatch(JSON.stringify(created), /base64/)
  assert.equal(reads, 0)
  const request = { op: 'file', vaultId: 'v', ids: ['i'], input: { file_id: attrs.id }, spec }
  assert.deepEqual(await execute(client, request), input.document)
  document.document = { ...attrs, id: 'replacement' }
  assert.deepEqual(await execute(client, request), { error: 'changed' })
  document.document = attrs
  attrs.size = 10 * 1024 * 1024 + 1
  assert.deepEqual(await execute(client, request), { error: 'size' })
  assert.equal(reads, 1)
})

test('commands use the OpenSSH representation of a 1Password SSH key', async () => {
  const header = '-----BEGIN OPENSSH PRIVATE KEY-----'
  const footer = '-----END OPENSSH PRIVATE KEY-----'
  const key = item('ssh_key', {
    fields: [
      {
        id: 'signing',
        sectionId: 'work',
        fieldType: 'SshKey',
        value: '-----BEGIN PRIVATE KEY-----',
        details: { content: { publicKey: 'public' } }
      }
    ]
  })
  const client = {
    items: { getAll: async () => ({ individualResponses: [{ content: key }] }) },
    secrets: {
      resolve: async reference => {
        assert.equal(reference, 'op://v/i/work/signing?ssh-format=openssh')
        return [header, 'a'.repeat(64), 'b'.repeat(8), footer].join('\n')
      }
    }
  }
  const [result] = await execute(client, { op: 'commands', vaultId: 'v', ids: ['i'], spec })
  assert.equal(result.private_key, [header, 'a'.repeat(64) + 'bbbbbb', 'bb', footer].join('\n'))
})

test('clearing identity fields hides the original aliases on the next read', () => {
  const contact = item('identity', {
    fields: [
      { id: 'firstname', fieldType: 'Text', value: 'Ada' },
      { id: 'cellphone', fieldType: 'Phone', value: '123' },
      { id: 'address', fieldType: 'Address', details: { content: { city: 'London' } } }
    ]
  })
  const before = read(contact, spec, true).fields
  assert.deepEqual([before.name, before.phone, before.city], ['Ada', '123', 'London'])
  patch(contact, spec, { fields: { name: '', phone: '', city: '' } })
  const after = read(contact, spec, true).fields
  assert.deepEqual([after.name, after.phone, after.city], ['', '', ''])
})
