// The only entry to the Mac desktop tools. Keep the private stdio connection
// and PID through exec so Stop, timeouts and parent exit still end the worker.
#import <Foundation/Foundation.h>
#import <OSAKit/OSAKit.h>
#import <Security/Security.h>
#import <CoreGraphics/CoreGraphics.h>
#import <libproc.h>
#import <mach-o/getsect.h>
#import <mach-o/ldsyms.h>
#import <spawn.h>
#import <signal.h>
#import <unistd.h>

// The paired app sends SIGTERM on Stop. While the mouse is down, let
// the script release it at the last point before the helper exits.
static volatile sig_atomic_t stopping;
static void cancelDrag(int signalNumber) { stopping = 1; }

@interface HexbotDrag : NSObject
@end
@implementation HexbotDrag
+ (void)beginDrag { signal(SIGTERM, cancelDrag); }
+ (BOOL)cancelled { return stopping != 0; }
+ (void)endDrag {
    signal(SIGTERM, SIG_DFL);
    if (stopping) _exit(0);
}
@end

// libSystem exports these but does not declare them in the public SDK.
// Fail closed if unavailable: never silently use the parent's permissions.
extern int responsibility_spawnattrs_setdisclaim(posix_spawnattr_t *, int) __attribute__((weak_import));
extern pid_t responsibility_get_pid_responsible_for_pid(pid_t) __attribute__((weak_import));

static NSDictionary *signingInfo(SecCodeRef code) {
    CFDictionaryRef info = NULL;
    if (SecCodeCopySigningInformation(code, kSecCSSigningInformation, &info)) return nil;
    return CFBridgingRelease(info);
}

// Ad-hoc builds have no signing team. Only accept the enclosing app, the
// adjacent daemon, or Cargo's local executable and tests.
static BOOL developmentParent(pid_t pid) {
    char path[PROC_PIDPATHINFO_MAXSIZE];
    if (proc_pidpath(pid, path, sizeof(path)) <= 0) return NO;
    NSString *caller = [NSString stringWithUTF8String:path].stringByResolvingSymlinksInPath;
    NSString *dir = NSBundle.mainBundle.bundlePath.stringByResolvingSymlinksInPath.stringByDeletingLastPathComponent;
    if ([caller isEqual:[dir stringByAppendingPathComponent:@"hexbot-core"]]) return YES;
    if ([dir.lastPathComponent isEqual:@"hexbot-native"]) dir = dir.stringByDeletingLastPathComponent;
    if ([dir.lastPathComponent isEqual:@"Resources"]) {
        NSString *bin = [dir.stringByDeletingLastPathComponent stringByAppendingPathComponent:@"MacOS"];
        return [caller.stringByDeletingLastPathComponent isEqual:bin];
    }
    // Cargo puts the helper in <profile>/build/hexbot-core-<hash>/out.
    NSString *build = dir.stringByDeletingLastPathComponent.stringByDeletingLastPathComponent;
    if (![build.lastPathComponent isEqual:@"build"]) return NO;
    NSString *profile = build.stringByDeletingLastPathComponent;
    return [caller isEqual:[profile stringByAppendingPathComponent:@"hexbot"]] ||
        [caller hasPrefix:[profile stringByAppendingPathComponent:@"deps/hexbot_core-"]];
}

// A different app must not be able to borrow the signed helper's grants by
// launching it with its own pipes.
static BOOL hexbotParent(void) {
    SecCodeRef selfCode = NULL, parent = NULL;
    if (SecCodeCopySelf(kSecCSDefaultFlags, &selfCode)) return NO;
    NSDictionary *info = signingInfo(selfCode);
    CFRelease(selfCode);
    if (!info) return NO;
    NSString *team = info[(__bridge NSString *)kSecCodeInfoTeamIdentifier];
    pid_t pid = getppid();
    if (!team) return ([info[(__bridge NSString *)kSecCodeInfoFlags] unsignedIntValue] & kSecCodeSignatureAdhoc)
        && developmentParent(pid) && pid == getppid();
    NSDictionary *attributes = @{(__bridge NSString *)kSecGuestAttributePid: @(pid)};
    if (SecCodeCopyGuestWithAttributes(NULL, (__bridge CFDictionaryRef)attributes, 0, &parent)) return NO;
    NSDictionary *caller = signingInfo(parent);
    NSString *identifier = caller[(__bridge NSString *)kSecCodeInfoIdentifier];
    // Older signed apps have the same identifiers but can run as Node.
    NSDictionary *plist = caller[(__bridge NSString *)kSecCodeInfoPList];
    BOOL valid = ([identifier isEqual:@"app.hexbot.daemon"] || [plist[@"HexbotComputerUse"] isEqual:@YES])
        && [team isEqual:caller[(__bridge NSString *)kSecCodeInfoTeamIdentifier]]
        && [@[@"app.hexbot.daemon", @"app.hexbot.desktop", @"app.hexbot.desktop.nightly",
              @"app.hexbot.client", @"app.hexbot.client.nightly",
              @"app.hexbot.desktop.dev", @"app.hexbot.client.dev"] containsObject:identifier]
        && SecCodeCheckValidity(parent, kSecCSDefaultFlags, NULL) == errSecSuccess
        && pid == getppid();
    CFRelease(parent);
    return valid;
}

int main(int argc, char **argv, char **envp) {
    @autoreleasepool {
        if (argc < 2 || argc > 3 || !responsibility_spawnattrs_setdisclaim ||
            !responsibility_get_pid_responsible_for_pid) return 1;
        if (responsibility_get_pid_responsible_for_pid(getpid()) != getpid()) {
            if (argc == 3) return 1;
            posix_spawnattr_t attr;
            if (posix_spawnattr_init(&attr) ||
                posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETEXEC) ||
                responsibility_spawnattrs_setdisclaim(&attr, 1)) return 1;
            const char *path = NSBundle.mainBundle.executablePath.fileSystemRepresentation;
            char *args[] = {argv[0], argv[1], "--independent", NULL};
            posix_spawn(NULL, path, NULL, &attr, args, envp);
            return 1;
        }
        if (!strcmp(argv[1], "--permissions")) {
            BOOL screen = CGPreflightScreenCaptureAccess();
            BOOL input = CGPreflightPostEventAccess();
            if (screen && input) puts("ready");
            else printf("Allow Hexbot Computer Use in %s on this Mac.\n",
                screen ? "Accessibility" : input ? "Screen Recording" : "Accessibility and Screen Recording");
            return 0;
        }
        if (strcmp(argv[1], "--stdio") || !hexbotParent()) return 1;

        // The tool code is part of the signed executable. Never take a
        // script, script path or arbitrary command from the caller.
        unsigned long length = 0;
        const unsigned char *bytes = getsectiondata(&_mh_execute_header, "__TEXT", "__mac_desktop", &length);
        NSString *source = [[NSString alloc] initWithBytes:bytes length:length encoding:NSUTF8StringEncoding];
        OSALanguage *language = [OSALanguage languageForName:@"JavaScript"];
        if (!language || !source.length) return 1;
        OSAScript *script = [[OSAScript alloc] initWithSource:source language:language];
        return [script executeAndReturnError:nil] ? 0 : 1;
    }
}
