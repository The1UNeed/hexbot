/** The desktop and phone describe the same daemon policy. */
export const APPROVAL_HELP = {
  smart:
    'Bots can use the internet and change files outside the workspace. A model checks flagged actions and asks you about risky or uncertain ones.',
  manual:
    'Ask you about flagged actions, such as deleting a folder or running inline code. Ordinary file changes and internet access run without asking.',
  off: 'Skip routine approvals and remove the sandbox. Bots can access credentials. Hexbot still blocks commands such as wiping a disk.'
}
