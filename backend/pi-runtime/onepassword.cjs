// A short-lived, daemon-only SDK client. Its only input and output are private
// pipes. Never print an SDK exception (it can include the rejected field).
const sdk = require('@1password/sdk')

const identity = [
  ['name', 'Full name'],
  ['email', 'Email', 'Email'],
  ['phone', 'Phone', 'Phone'],
  ['company', 'Company'],
  ['address1', 'Address'],
  ['address2', 'Address line 2'],
  ['city', 'City'],
  ['region', 'State or region'],
  ['postcode', 'Postal code'],
  ['country', 'Country'],
  ['birthday', 'Birthday'],
  ['passport', 'Passport number', 'Concealed'],
  ['license', 'Driver’s license number', 'Concealed'],
  ['national_id', 'ID number', 'Concealed']
]
const standard = {
  login: [
    ['username', 'username'],
    ['password', 'password', 'Concealed'],
    ['code', 'One-time password', 'Totp']
  ],
  api_key: [
    ['credential', 'Credential', 'Concealed'],
    ['variable', 'Variable'],
    ['url', 'Service', 'Url']
  ],
  ssh_key: [
    ['private_key', 'Private key', 'SshKey'],
    ['host', 'Host']
  ],
  identity
}
function fieldFor(item, key) {
  // A custom field may reuse a built-in id. Never promote a concealed
  // value, OTP seed or private key to a public username, variable or host.
  const publicKinds = {
    username: ['Text', 'Email'],
    variable: ['Text'],
    host: ['Text', 'Url'],
    url: ['Text', 'Url']
  }
  const matches = item.fields.filter(
    f => f.id === key && (!publicKinds[key] || publicKinds[key].includes(f.fieldType))
  )
  if (key === 'code' || key === 'private_key') {
    return item.fields.find(f => f.fieldType === (key === 'code' ? 'Totp' : 'SshKey'))
  }
  return matches.find(f => !f.sectionId) ?? matches[0]
}
function display(field) {
  if (field.fieldType === 'Totp') return field.details?.content?.code || ''
  if (field.fieldType === 'Address' && field.details?.content) {
    const { street, city, state, zip, country } = field.details.content
    return [street, city, state, zip, country].filter(Boolean).join(', ')
  }
  return field.value || ''
}
function read(item, spec, reveal = false) {
  const type = Object.keys(spec).find(k => spec[k][0] === item.category) ?? 'unsupported'
  const get = key => fieldFor(item, key)?.value || ''
  const known = standard[type] ?? spec[type]?.[3] ?? []
  const mapped = new Set(known.map(([key]) => fieldFor(item, key)))
  const row = {
    id: 'op:' + item.vaultId + ':' + item.id,
    type,
    title: item.title,
    version: item.version,
    notes: '',
    has_notes: Boolean(item.notes),
    url: '',
    username: '',
    icon: null,
    updated_at: Math.floor(+item.updatedAt / 1000),
    details: [],
    files: [item.document, ...item.files.map(f => f.attributes)]
      .filter(Boolean)
      .map(({ id, name, size }) => ({ id, name, size }))
  }
  const out = { item: row }
  if (type === 'login' || type === 'password') row.url = item.websites[0]?.url || ''
  if (type === 'login') {
    row.username = get('username')
    row.has_password = Boolean(get('password'))
    row.has_code = Boolean(get('code'))
    if (reveal) {
      out.password = get('password')
      const code = fieldFor(item, 'code')?.details?.content?.code
      if (code) out.code = { code, valid_for: 30 - (Math.floor(Date.now() / 1000) % 30) }
    }
  } else if (type === 'api_key') {
    row.variable = get('variable')
    row.url = get('url')
    row.has_key = Boolean(get('credential'))
    if (reveal) out.key = get('credential')
  } else if (type === 'ssh_key') {
    const attrs = fieldFor(item, 'private_key')?.details?.content
    row.host = get('host')
    row.public_key = attrs?.publicKey || ''
    row.fingerprint = attrs?.fingerprint
    row.algorithm = attrs?.keyType
    if (reveal) out.private_key = get('private_key')
  } else if (type === 'identity') {
    // An explicitly cleared field overrides the native 1Password alias.
    const address = item.fields.find(f => f.fieldType === 'Address')?.details?.content
    const fallback = {
      name: ['firstname', 'initial', 'lastname'].map(get).filter(Boolean).join(' '),
      phone: get('defphone') || get('cellphone'),
      email: get('username').includes('@') ? get('username') : '',
      address1: address?.street,
      city: address?.city,
      region: address?.state,
      country: address?.country,
      postcode: address?.zip
    }
    const fields = Object.fromEntries(
      identity.map(([id]) => [id, fieldFor(item, id)?.value ?? fallback[id] ?? ''])
    )
    row.fields = Object.keys(fields).filter(key => fields[key])
    if (reveal) out.fields = fields
  }
  if (reveal) {
    out.notes = item.notes
    out.values = {}
  }
  // Existing custom fields stay in their original sections. Only labels
  // travel on the ordinary list, including for Secure Notes.
  for (const [index, f] of item.fields.entries()) {
    if (standard[type] && mapped.has(f)) continue
    const section = item.sections.find(s => s.id === f.sectionId)?.title
    const key = mapped.has(f) ? f.id : 'field_' + index
    const label = [section, f.title || f.id].filter(Boolean).join(' · ')
    const editable = ![
      'Unsupported',
      'Reference',
      'SshKey',
      'Address',
      'Totp',
      'Menu',
      'CreditCardType'
    ].includes(f.fieldType)
    row.details.push({ key, label, editable, kind: f.fieldType })
    if (reveal) out.values[key] = display(f)
  }
  return out
}
function patch(item, spec, input) {
  const type = Object.keys(spec).find(k => spec[k][0] === item.category)
  if (!type || item.fields.some(f => f.fieldType === 'Unsupported')) throw Error()
  if (input.title) item.title = input.title
  if (input.notes !== undefined) item.notes = input.notes
  if ((type === 'login' || type === 'password') && input.url !== undefined) {
    if (!input.url) item.websites.shift()
    else if (item.websites.length) item.websites[0].url = input.url
    else
      item.websites.push({
        url: input.url,
        label: 'website',
        autofillBehavior: sdk.AutofillBehavior.ExactDomain
      })
  }
  const definitions = standard[type] ?? spec[type][3]
  const values =
    type === 'identity' ? (input.fields ?? {}) : standard[type] ? input : (input.values ?? {})
  for (const [id, title, fieldType = 'Text'] of definitions) {
    const value = values[type === 'api_key' && id === 'credential' ? 'key' : id]
    if (typeof value !== 'string') continue
    const existing = fieldFor(item, id)
    if (existing) {
      if (['Address', 'Reference', 'Menu', 'CreditCardType'].includes(existing.fieldType))
        throw Error()
      if (fieldType === 'Totp' && !value) item.fields.splice(item.fields.indexOf(existing), 1)
      else if (existing.value !== value) {
        existing.value = value
        delete existing.details
      }
    } else if (value || type === 'identity') item.fields.push({ id, title, fieldType, value })
  }
  return item
}
async function execute(client, { op, vaultId, ids, input, spec }, beforeWrite) {
  if (op === 'connect') {
    const vaults = await client.vaults.list({ decryptDetails: true })
    if (
      vaults.length !== 1 ||
      vaults[0].vaultType !== sdk.VaultType.UserCreated ||
      vaults[0].title !== 'Hexbot'
    )
      return { error: 'scope' }
    const { id } = vaults[0]
    await client.items.list(id)
    return { id }
  }
  if (op === 'list' || op === 'commands') {
    const list =
      op === 'list'
        ? (await client.items.list(vaultId))
            .filter(v => v.state === sdk.ItemState.Active)
            .map(v => v.id)
        : ids
    const results = []
    for (let i = 0; i < list.length; i += 50) {
      const batch = list.slice(i, i + 50)
      const { individualResponses } = await client.items.getAll(vaultId, batch)
      const byId = new Map(individualResponses.map(r => [r.content?.id, r.content]))
      for (const id of batch) {
        const item = byId.get(id)
        if (!item || item.vaultId !== vaultId) throw Error()
        const result = read(item, spec, op === 'commands')
        if (result.private_key) {
          // Items can return PKCS#8. Ask 1Password for OpenSSH and use its
          // standard 70-column wrapping, as required by the daemon's parser.
          let key = result.private_key
          if (!key.startsWith('-----BEGIN OPENSSH PRIVATE KEY-----')) {
            const field = fieldFor(item, 'private_key')
            if (!field.id || !result.item.public_key) throw Error()
            const path = [vaultId, id, field.sectionId, field.id].filter(Boolean).join('/')
            key = await client.secrets.resolve(`op://${path}?ssh-format=openssh`)
          }
          const lines = key.trim().split(/\r?\n/)
          const header = lines.shift()
          const footer = lines.pop()
          result.private_key = [header, ...lines.join('').match(/.{1,70}/g), footer].join('\n')
        }
        results.push(result)
      }
    }
    return results
  }
  const current = ids.length ? await client.items.get(vaultId, ids[0]) : undefined
  if (ids.length && (current?.vaultId !== vaultId || current.id !== ids[0])) throw Error()
  if (op === 'read' || op === 'reveal') return read(current, spec, op === 'reveal')
  if (op === 'delete') {
    await beforeWrite?.()
    await client.items.delete(vaultId, ids[0])
    return {}
  }
  if (op === 'file') {
    const file = [current.document, ...current.files.map(f => f.attributes)].find(
      f => f?.id === input.file_id
    )
    if (!file) return { error: 'changed' }
    if (file.size > 10 * 1024 * 1024) return { error: 'size' }
    const bytes = await client.items.files.read(vaultId, current.id, file)
    return { name: file.name, base64: Buffer.from(bytes).toString('base64') }
  }
  if (op !== 'save') throw Error()
  if (current && current.version !== input.version) return { error: 'changed' }
  if (current && current.category !== spec[input.type][0]) throw Error()
  const item = current ?? {
    vaultId,
    category: spec[input.type][0],
    title: input.title,
    fields: [],
    sections: [],
    websites: [],
    tags: [],
    notes: ''
  }
  // Apply edits by the field's original index before adding/removing fields.
  if (current && input.values) {
    for (const field of read(current, spec).item.details) {
      if (!field.editable || !field.key.startsWith('field_')) continue
      const value = input.values[field.key]
      if (typeof value === 'string') current.fields[Number(field.key.slice(6))].value = value
    }
  }
  patch(item, spec, input)
  if (input.document) {
    const content = new Uint8Array(Buffer.from(input.document.base64, 'base64'))
    if (!content.length || content.length > 10 * 1024 * 1024) return { error: 'size' }
    item.document = { name: input.document.name, content }
  }
  await beforeWrite?.()
  return read(await (current ? client.items.put(item) : client.items.create(item)), spec)
}
async function main() {
  const lines = require('node:readline')
    .createInterface({ input: process.stdin })
    [Symbol.asyncIterator]()
  const request = JSON.parse((await lines.next()).value)
  const client = await sdk.createClient({
    auth: request.token,
    integrationName: 'Hexbot',
    integrationVersion: 'v1.0.0'
  })
  // Stop during authentication or item retrieval must still cancel the write.
  // Only a fresh newline from the daemon releases a pending mutation.
  const result = await execute(
    client,
    request,
    request.checkStop
      ? async () => {
          process.stdout.write('?')
          if ((await lines.next()).value !== '') throw Error()
        }
      : undefined
  )
  process.stdin.destroy()
  process.stdout.write(JSON.stringify(result))
}
module.exports = { read, patch, execute, main }
