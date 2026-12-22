/** The desktop and phone describe the same daemon policy. */
const interactive = {
  smart:
    'Bots can use the internet. A model checks risky actions and changes outside the workspace. It stops bad ones, and asks you only when the decision is yours.',
  manual:
    'Ask you about flagged actions, such as deleting a folder or running inline code. Ordinary file changes and internet access run without asking.',
  off: 'Skip routine approvals and remove the sandbox. Bots can access credentials. Hexbot still blocks commands such as wiping a disk.'
}

const previous = {
  smart: 'A model checks commands that need internet access and changes outside the workspace.',
  manual: 'Ask before file changes and commands that need internet access or write access.',
  off: 'Skip approvals and remove the sandbox. Bots can access credentials.'
}

export function approvalHelp(interactiveApprovals?: boolean) {
  return interactiveApprovals ? interactive : previous
}
