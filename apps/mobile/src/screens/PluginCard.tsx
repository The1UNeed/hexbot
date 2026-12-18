import { Ionicons } from '@expo/vector-icons'
import { useCallback, useState } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'

import { DONE, pluginSelection, toggleBot, VERBS } from '../../../web/src/lib/plugin-card'
import { pluginFormIcon } from '../../../web/src/lib/plugin-icons'
import type { PluginForm } from '../../../web/src/lib/types'
import type { Rpc } from '../core/types'
import { Button, mono, radius, Text, useTheme } from '../ui'
import { PluginIcon } from '../ui/PluginIcon'

import { CardField, CardStatus, ConnectCard, cardStyles } from './ConnectCard'
import { SubscriptionSignIn } from './SubscriptionSignIn'
import type { ApprovalChoice, ApprovalRequestView, CardAnswer } from './types'

/**
 * The card a bot shows with `hexbot_plugins` to install a plugin, turn one
 * on, or set one up. Setup folds behind Connect, like a sign-in; the keys
 * typed go to the daemon with the answer, which saves them as Settings,
 * Plugins does. The bot never sees them.
 */
export function PluginCard({
  form,
  joined,
  onAnswer,
  request,
  rpc
}: {
  form: PluginForm
  joined?: boolean
  onAnswer: (
    requestId: string,
    choice: ApprovalChoice,
    answer?: CardAnswer
  ) => Promise<unknown> | void
  request: ApprovalRequestView
  /** For a subscription sign-in, such as SuperGrok for X search. */
  rpc?: Rpc
}) {
  const theme = useTheme()
  const [open, setOpen] = useState(form.action !== 'setup')
  const [excluded, setExcluded] = useState<string[]>([])
  const selection = pluginSelection(form, excluded)
  const [values, setValues] = useState<Record<string, string>>({})
  const [provider, setProvider] = useState(form.provider ?? form.providers?.[0]?.id ?? null)
  const [sent, setSent] = useState<ApprovalChoice | null>(null)
  const [busy, setBusy] = useState(false)
  const [signedIn, setSignedIn] = useState(false)
  const [renewing, setRenewing] = useState(false)
  const onSignedIn = useCallback(() => setSignedIn(true), [])
  const decided = request.decision ?? sent
  const id = request.requestId
  const setup = form.action === 'setup'
  const fields = form.fields.filter(field => !field.provider || field.provider === provider)
  const chosen = form.providers?.find(option => option.id === provider)
  // A subscription waits for its sign-in; there is nothing to connect before
  // it. Without rpc the card cannot sign in, so the daemon's test says so.
  const needsSignIn = Boolean(
    rpc && chosen?.sign_in && (renewing || (!chosen.configured && !signedIn))
  )
  const missing =
    selection.empty ||
    needsSignIn ||
    (setup && fields.some(field => !field.optional && !field.set && !values[field.key]?.trim()))
  const about = chosen?.description

  // Settled only once the daemon took the answer; a failure keeps the form.
  const answer = async (choice: ApprovalChoice) => {
    setBusy(true)
    try {
      const typed = Object.fromEntries(
        fields.flatMap(field => {
          const value = values[field.key]?.trim()
          return value ? [[field.key, value]] : []
        })
      )
      await onAnswer(
        id,
        choice,
        choice === 'deny' ? undefined : { ...selection.answer, provider, values: typed }
      )
      setSent(choice)
      setValues({})
    } catch {
      // The app shows the error; the form stays for another try.
    } finally {
      setBusy(false)
    }
  }

  // What an install runs stays on the card: the user approves exactly that.
  const run = form.action === 'install' ? (form.run ?? (form.detail ? [form.detail] : [])) : []

  return (
    <ConnectCard
      joined={joined}
      accessibilityLabel={decided ? undefined : `${VERBS[form.action]} ${form.name}`}
      action={
        open ? null : (
          <Button
            label={VERBS[form.action]}
            onPress={() => setOpen(true)}
            style={cardStyles.headButton}
            testID={`plugin-${id}-open`}
          />
        )
      }
      icon={<PluginIcon icon={pluginFormIcon(form)} size={36} />}
      status={
        decided ? (
          <CardStatus
            done={decided !== 'deny' && !request.failed}
            label={
              decided === 'deny' ? 'Not now' : request.failed ? "Didn't work" : DONE[form.action]
            }
          />
        ) : null
      }
      subtitle={form.description || null}
      testID={`plugin-${id}`}
      title={form.name}
    >
      {decided || !open ? null : (
        <>
          {form.bots ? (
            <View style={styles.providers}>
              {form.bots.map(({ name, label }) => {
                const checked = !excluded.includes(name)
                return (
                  <Pressable
                    accessibilityLabel={label}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked, disabled: busy }}
                    disabled={busy}
                    key={name}
                    onPress={() => setExcluded(current => toggleBot(current, name))}
                    style={[
                      styles.bot,
                      {
                        backgroundColor: checked ? theme.fill : theme.background,
                        borderColor: checked ? theme.fill : theme.hairline
                      }
                    ]}
                    testID={`plugin-${id}-bot-${name}`}
                  >
                    <Ionicons
                      color={checked ? theme.ink : theme.muted}
                      name={checked ? 'checkmark-circle' : 'ellipse-outline'}
                      size={17}
                    />
                    <Text style={{ flexShrink: 1 }} variant="footnote">
                      {label}
                    </Text>
                  </Pressable>
                )
              })}
            </View>
          ) : form.other ? (
            <Text tone="muted" variant="footnote">
              For {form.bot}
            </Text>
          ) : null}
          {run.length ? (
            <View style={[styles.run, { backgroundColor: theme.fill }]}>
              <Text style={{ fontFamily: mono }} variant="caption">
                {run.join('\n')}
              </Text>
            </View>
          ) : null}
          {form.providers && form.providers.length > 1 ? (
            <View accessibilityRole="radiogroup" style={styles.providers}>
              {form.providers.map(option => {
                const chosen = option.id === provider
                return (
                  <Pressable
                    accessibilityRole="radio"
                    accessibilityState={{ checked: chosen }}
                    key={option.id}
                    onPress={() => setProvider(option.id)}
                    style={[styles.provider, { backgroundColor: chosen ? theme.ink : theme.fill }]}
                    testID={`plugin-${id}-provider-${option.id}`}
                  >
                    <Text style={{ color: chosen ? theme.onInk : theme.text }} variant="footnote">
                      {option.label}
                    </Text>
                  </Pressable>
                )
              })}
            </View>
          ) : null}
          {about ? (
            <Text tone="muted" variant="footnote">
              {about}
            </Text>
          ) : null}
          {chosen?.sign_in && rpc ? (
            <SubscriptionSignIn
              configured={Boolean(chosen.configured) || signedIn}
              grant={chosen.sign_in}
              key={chosen.id}
              label={chosen.label}
              onRenewingChange={setRenewing}
              onSignedIn={onSignedIn}
              renewing={renewing}
              rpc={rpc}
              style={cardStyles.button}
              testID={`plugin-${id}-sign-in`}
            />
          ) : null}
          {fields.map((field, index) => (
            <CardField
              autoFocus={setup && index === 0}
              key={field.key}
              label={field.label}
              link={field.url}
              onChangeText={value => setValues(current => ({ ...current, [field.key]: value }))}
              placeholder={field.set ? `Saved${field.hint ? ` ${field.hint}` : ''}` : undefined}
              secret={field.secret !== false}
              testID={`plugin-${id}-${field.key}`}
              value={values[field.key] ?? ''}
            />
          ))}
          <View style={cardStyles.actions}>
            {/* One primary button: Sign in first, then this. */}
            {needsSignIn ? null : (
              <Button
                busy={busy}
                disabled={missing}
                label={selection.submit}
                onPress={() => void answer('once')}
                style={cardStyles.button}
                testID={`plugin-${id}-submit`}
              />
            )}
            <Button
              disabled={busy}
              label="Not now"
              onPress={() => void answer('deny')}
              style={[cardStyles.button, { backgroundColor: theme.inset }]}
              testID={`plugin-${id}-cancel`}
              variant="secondary"
            />
          </View>
        </>
      )}
    </ConnectCard>
  )
}

const styles = StyleSheet.create({
  bot: {
    alignItems: 'center',
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: 5,
    minHeight: 40,
    maxWidth: '100%',
    paddingLeft: 9,
    paddingRight: 12
  },
  provider: { borderRadius: radius.pill, minHeight: 32, justifyContent: 'center', paddingHorizontal: 12 },
  providers: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  run: { borderRadius: 8, paddingHorizontal: 8, paddingVertical: 4 }
})
