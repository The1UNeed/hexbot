import { createFileRoute } from '@tanstack/react-router'
import { lazy, Suspense } from 'react'

const OnboardingPage = lazy(() =>
  import('../app/onboarding').then(module => ({ default: module.OnboardingPage }))
)

export const Route = createFileRoute('/onboarding')({ component: OnboardingRoute })

function OnboardingRoute() {
  return (
    <Suspense fallback={null}>
      <OnboardingPage />
    </Suspense>
  )
}
