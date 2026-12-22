/**
 * Brands' own logo files, by `BRAND_ICONS` key, and Google's and
 * Microsoft's own sign-in buttons. They are drawn as images so that nothing
 * of them is recoloured or redrawn, which their brand guidelines forbid. The
 * files and where each came from are in src/assets/brands/README.md.
 */
import applecalendar from '../assets/brands/applecalendar.png'
import applecontacts from '../assets/brands/applecontacts.png'
import applehealth from '../assets/brands/applehealth.png'
import applemail from '../assets/brands/applemail.png'
import applemessages from '../assets/brands/applemessages.png'
import applenotes from '../assets/brands/applenotes.png'
import applereminders from '../assets/brands/applereminders.png'
import context7 from '../assets/brands/context7.png'
import gmail from '../assets/brands/gmail.svg'
import google from '../assets/brands/google.svg'
import googlecalendar from '../assets/brands/googlecalendar.svg'
import googledocs from '../assets/brands/googledocs.svg'
import googledrive from '../assets/brands/googledrive.svg'
import googlesheets from '../assets/brands/googlesheets.svg'
import googleslides from '../assets/brands/googleslides.svg'
import googletasks from '../assets/brands/googletasks.svg'
import microsoft from '../assets/brands/microsoft.svg'
import microsoftexcel from '../assets/brands/microsoftexcel.svg'
import microsoftonedrive from '../assets/brands/microsoftonedrive.svg'
import microsoftoutlook from '../assets/brands/microsoftoutlook.svg'
import microsoftpowerpoint from '../assets/brands/microsoftpowerpoint.svg'
import microsofttodo from '../assets/brands/microsofttodo.svg'
import microsoftword from '../assets/brands/microsoftword.svg'
import playwright from '../assets/brands/playwright.svg'
import pstack from '../assets/brands/pstack.png'
import signInGoogleDark from '../assets/brands/signin-google-dark.svg'
import signInGoogleLight from '../assets/brands/signin-google-light.svg'
import signInMicrosoftDark from '../assets/brands/signin-microsoft-dark.svg'
import signInMicrosoftLight from '../assets/brands/signin-microsoft-light.svg'

export const BRAND_LOGOS: Record<string, string> = {
  applecalendar,
  applecontacts,
  applehealth,
  applemail,
  applemessages,
  applenotes,
  applereminders,
  context7,
  gmail,
  google,
  googlecalendar,
  googledocs,
  googledrive,
  googlesheets,
  googleslides,
  googletasks,
  microsoft,
  microsoftexcel,
  microsoftonedrive,
  microsoftoutlook,
  microsoftpowerpoint,
  microsofttodo,
  microsoftword,
  playwright,
  pstack
}

/**
 * "Sign in with Google" and "Sign in with Microsoft" as each publishes them
 * for apps, in the light and dark versions both allow, at their own sizes.
 */
export const SIGN_IN_BUTTONS = {
  google: { dark: signInGoogleDark, height: 40, light: signInGoogleLight, width: 180 },
  microsoft: { dark: signInMicrosoftDark, height: 41, light: signInMicrosoftLight, width: 215 }
} as const
