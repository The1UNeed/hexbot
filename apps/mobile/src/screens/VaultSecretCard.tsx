import { Ionicons } from '@expo/vector-icons'
import { useState } from 'react'
import { StyleSheet, View } from 'react-native'

import { cardFields, typeLabel } from '../../../web/src/lib/vault'
import type { VaultSecretForm } from '../../../web/src/lib/types'
import { Button, Field, Text, useTheme } from '../ui'

import { CardField, CardStatus, ConnectCard, cardStyles } from './ConnectCard'
import type { ApprovalChoice, ApprovalRequestView, CardAnswer } from './types'

/** Card answers go to the daemon. Only the title and decision stay in chat. */
export function VaultSecretCard({
  form,
  joined,
  onAnswer,
  request
}: {
  form: VaultSecretForm
  joined?: boolean
  onAnswer: (
    requestId: string,
    choice: ApprovalChoice,
    answer?: CardAnswer
  ) => Promise<unknown> | void
  request: ApprovalRequestView
}) {
  const theme = useTheme()
  const ssh = form.type === 'ssh_key'
  const noun = typeLabel(form.type)
  const record = !ssh && form.type !== 'api_key'
  const [values, setValues] = useState<Record<string, string>>({})
  const [open, setOpen] = useState(false)
  const [secret, setSecret] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [sent, setSent] = useState<ApprovalChoice | null>(null)
  const [busy, setBusy] = useState(false)
  const decided = request.decision ?? sent
  const id = request.requestId
  const where = ssh ? form.host : form.variable ? `$${form.variable}` : form.site

  // Settled only once the daemon took the answer; a failure keeps the form.
  const answer = async (choice: ApprovalChoice) => {
    setBusy(true)
    try {
      await onAnswer(
        id,
        choice,
        choice === 'deny'
          ? undefined
          : { passphrase, secret: record ? JSON.stringify(values) : secret }
      )
      setSent(choice)
      setSecret('')
      setValues({})
      setPassphrase('')
    } catch {
      // The app shows the error; the form stays for another try.
    } finally {
      setBusy(false)
    }
  }

  return (
    <ConnectCard
      vault
      joined={joined}
      accessibilityLabel={decided ? undefined : `Add your ${form.title} ${noun}`}
      action={
        open ? null : (
          <Button
            label={record ? 'Add details' : 'Add key'}
            onPress={() => setOpen(true)}
            style={cardStyles.headButton}
            testID={`vault-secret-${id}-open`}
          />
        )
      }
      icon={
        <View style={[styles.icon, { borderColor: theme.hairline }]}>
          <Ionicons
            color={theme.muted}
            name={
              ssh
                ? 'terminal-outline'
                : form.type === 'secure_note'
                  ? 'book-outline'
                  : form.type === 'identity'
                    ? 'id-card-outline'
                    : 'key-outline'
            }
            size={18}
          />
        </View>
      }
      status={
        decided ? (
          <CardStatus
            done={decided !== 'deny' && !request.failed}
            label={decided === 'deny' ? 'Not now' : request.failed ? "Didn't work" : 'Saved'}
          />
        ) : null
      }
      subtitle={
        form.update ? `The saved ${noun} didn't work` : [noun, where].filter(Boolean).join(' · ')
      }
      testID={`vault-secret-${id}`}
      title={form.title}
    >
      {decided || !open ? null : (
        <>
          {record ? (
            cardFields(form.type).map(({ key, label }) => {
              const props = {
                testID: `vault-secret-${id}-${key}`,
                label,
                value: values[key] ?? '',
                onChangeText: (value: string) =>
                  setValues(current => ({ ...current, [key]: value }))
              }
              return key === 'notes' ? (
                <Field key={key} {...props} multiline autoCorrect={false} />
              ) : (
                <CardField key={key} {...props} secret />
              )
            })
          ) : ssh ? (
            <Field
              autoCapitalize="none"
              autoCorrect={false}
              autoFocus
              label="Private key"
              multiline
              onChangeText={setSecret}
              placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
              testID={`vault-secret-${id}-key`}
              value={secret}
            />
          ) : (
            <CardField
              autoFocus
              label="Key"
              onChangeText={setSecret}
              secret
              testID={`vault-secret-${id}-key`}
              value={secret}
            />
          )}
          {ssh ? (
            <CardField
              label="Passphrase (if the key has one)"
              onChangeText={setPassphrase}
              secret
              testID={`vault-secret-${id}-passphrase`}
              value={passphrase}
            />
          ) : null}
          <Text tone="muted" variant="footnote">
            {record
              ? 'Saved for every bot. What you enter here stays out of chat.'
              : form.update
                ? 'Saved in your vault; the bots that had it keep it. The bot never sees it.'
                : 'Saved in your vault for all your bots. The bot never sees it.'}
          </Text>
          <View style={cardStyles.actions}>
            <Button
              busy={busy}
              disabled={
                record
                  ? form.type === 'password'
                    ? !values.password?.trim()
                    : !Object.values(values).some(v => v.trim())
                  : !secret.trim()
              }
              label="Save"
              onPress={() => void answer('once')}
              style={cardStyles.button}
              testID={`vault-secret-${id}-submit`}
            />
            <Button
              disabled={busy}
              label="Not now"
              onPress={() => void answer('deny')}
              style={[cardStyles.button, { backgroundColor: theme.inset }]}
              testID={`vault-secret-${id}-cancel`}
              variant="secondary"
            />
          </View>
        </>
      )}
    </ConnectCard>
  )
}

const styles = StyleSheet.create({
  icon: {
    alignItems: 'center',
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    height: 36,
    justifyContent: 'center',
    width: 36
  }
})
