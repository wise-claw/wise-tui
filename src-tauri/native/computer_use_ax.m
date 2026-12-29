// Native semantic actions only. Returning 0 is a promise that no write was sent.
#import <ApplicationServices/ApplicationServices.h>
#import <Foundation/Foundation.h>

static id AXRead(id object, CFStringRef key) {
    CFTypeRef result = NULL;
    AXError status = AXUIElementCopyAttributeValue((__bridge AXUIElementRef)object, key, &result);
    if (status != kAXErrorSuccess) return nil;
    return CFBridgingRelease(result);
}

// macOS returns per-key AX errors in a successful multi-attribute reply.
// Only absent/unsupported optional attributes may be treated as missing.
static NSArray *ReadGroup(id node, NSArray *keys) {
    CFArrayRef raw = NULL;
    AXError status = AXUIElementCopyMultipleAttributeValues((__bridge AXUIElementRef)node,
        (__bridge CFArrayRef)keys, 0, &raw);
    NSArray *values = CFBridgingRelease(raw);
    if (status != kAXErrorSuccess || values.count != keys.count) return nil;
    for (id value in values) {
        AXError error;
        if (CFGetTypeID((__bridge CFTypeRef)value) == AXValueGetTypeID() &&
            AXValueGetType((__bridge AXValueRef)value) == kAXValueAXErrorType &&
            (!AXValueGetValue((__bridge AXValueRef)value, kAXValueAXErrorType, &error) ||
             (error != kAXErrorNoValue && error != kAXErrorAttributeUnsupported))) return nil;
    }
    return values;
}

static BOOL FrameValues(id position, id size, CGRect *out) {
    return position && size &&
        CFGetTypeID((__bridge CFTypeRef)position) == AXValueGetTypeID() &&
        CFGetTypeID((__bridge CFTypeRef)size) == AXValueGetTypeID() &&
        AXValueGetValue((__bridge AXValueRef)position, kAXValueCGPointType, &out->origin) &&
        AXValueGetValue((__bridge AXValueRef)size, kAXValueCGSizeType, &out->size) &&
        !CGRectIsEmpty(*out);
}

static BOOL AXFrame(id object, CGRect *out) {
    NSArray *values = ReadGroup(object, @[@"AXPosition", @"AXSize"]);
    return values && FrameValues(values[0], values[1], out);
}

static BOOL SameFrame(CGRect a, CGRect b) {
    return fabs(a.origin.x-b.origin.x) <= 1 && fabs(a.origin.y-b.origin.y) <= 1 &&
        fabs(a.size.width-b.size.width) <= 1 && fabs(a.size.height-b.size.height) <= 1;
}

// Sample only the pinned window's compositor bounds. AX can already expose
// the final layout while the visible window is still scaling into place.
bool wise_capture_bounds(int pid, unsigned int wid, double out[4]) {
    if (pid <= 0 || !wid || !out) return false;
    @autoreleasepool {
        @try {
            NSArray *rows = CFBridgingRelease(CGWindowListCopyWindowInfo(
                kCGWindowListOptionIncludingWindow, wid));
            for (NSDictionary *row in rows) {
                if ([row[(__bridge NSString *)kCGWindowNumber] unsignedIntValue] != wid ||
                    [row[(__bridge NSString *)kCGWindowOwnerPID] intValue] != pid) continue;
                NSDictionary *bounds = row[(__bridge NSString *)kCGWindowBounds];
                CGRect rect;
                if (!bounds || !CGRectMakeWithDictionaryRepresentation(
                        (__bridge CFDictionaryRef)bounds, &rect) || CGRectIsEmpty(rect)) return false;
                out[0] = rect.origin.x;
                out[1] = rect.origin.y;
                out[2] = rect.size.width;
                out[3] = rect.size.height;
                return true;
            }
        } @catch (NSException *error) { return false; }
    }
    return false;
}

// AX and Core Graphics expose different identifiers. Start with an O(1)
// window lookup to reject missing/offscreen/non-standard windows immediately,
// then verify one-to-one geometry matching across onscreen layer-0 windows.
static id FindWindow(pid_t pid, CGWindowID wid, id app, CGRect *frame, BOOL *settling) {
    *settling = NO;
    NSArray *single = CFBridgingRelease(CGWindowListCopyWindowInfo(
        kCGWindowListOptionIncludingWindow, wid));
    BOOL found = NO;
    for (NSDictionary *item in single) {
        if ([item[(__bridge NSString *)kCGWindowNumber] unsignedIntValue] != wid ||
            [item[(__bridge NSString *)kCGWindowOwnerPID] intValue] != pid) continue;
        if (![item[(__bridge NSString *)kCGWindowIsOnscreen] boolValue] ||
            [item[(__bridge NSString *)kCGWindowLayer] intValue] != 0) return nil;
        NSDictionary *bounds = item[(__bridge NSString *)kCGWindowBounds];
        CGRect rect;
        if (!bounds || !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bounds, &rect) ||
            CGRectIsEmpty(rect)) return nil;
        *frame = rect;
        found = YES;
        break;
    }
    if (!found) return nil;

    NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly, kCGNullWindowID));
    NSUInteger matches = 0;
    for (NSDictionary *item in windows) {
        if ([item[(__bridge NSString *)kCGWindowOwnerPID] intValue] != pid) continue;
        if ([item[(__bridge NSString *)kCGWindowLayer] intValue] != 0) continue;
        CGRect rect;
        NSDictionary *bounds = item[(__bridge NSString *)kCGWindowBounds];
        if (!bounds || !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bounds, &rect)) continue;
        if (SameFrame(*frame, rect)) matches++;
    }
    if (matches != 1) return nil;
    id match = nil;
    NSArray *axWindows = AXRead(app, kAXWindowsAttribute);
    if (![axWindows isKindOfClass:NSArray.class] || axWindows.count > 24) return nil;
    NSUInteger scaling = 0;
    for (id window in axWindows) {
        CGRect bounds;
        if (!AXFrame(window, &bounds)) continue;
        if (SameFrame(*frame, bounds)) {
            if (match) return nil;
            match = window;
        } else if (fabs(CGRectGetMidX(*frame) - CGRectGetMidX(bounds)) <= 1 &&
                   fabs(CGRectGetMidY(*frame) - CGRectGetMidY(bounds)) <= 1 &&
                   fabs(frame->size.width - bounds.size.width) <= bounds.size.width * 0.12 &&
                   fabs(frame->size.height - bounds.size.height) <= bounds.size.height * 0.12) {
            scaling++;
        }
    }
    // A near match can trigger a fresh read. It can never authorize a write.
    if (!match) {
        *settling = scaling == 1;
        return nil;
    }
    if ([AXRead(match, kAXMinimizedAttribute) boolValue]) return nil;
    return match;
}

typedef bool (*WriteAllowed)(const void *);

// The monitor runs on a private run loop. No global input hooks and no
// attempt to change or restore the user's focus. The callback context
// belongs to the synchronous caller until every source is detached.
typedef bool (*FocusSignal)(void *, int, int);
typedef struct {
    FocusSignal signal;
    void *context;
    int pid;
} FocusWatch;

static void Activated(AXObserverRef observer, AXUIElementRef element,
                      CFStringRef notification, void *context) {
    (void)observer;
    (void)element;
    if (!CFEqual(notification, kAXApplicationActivatedNotification)) return;
    FocusWatch *watch = context;
    watch->signal(watch->context, 2, watch->pid);
}

void wise_ax_watch_background(const int *pids, size_t count, FocusSignal signal, void *context) {
    @autoreleasepool {
        CFStringRef mode = CFSTR("WiseBackgroundActivation");
        NSMutableArray *observers = [NSMutableArray array];
        FocusWatch watches[16];
        @try {
            if (!count || count > 16 || !AXIsProcessTrusted()) return;
            for (size_t i = 0; i < count; ++i) {
                if (!signal(context, 0, 0)) return;
                if (pids[i] <= 0) continue;
                id app = CFBridgingRelease(AXUIElementCreateApplication(pids[i]));
                if (!app) continue;
                AXUIElementRef element = (__bridge AXUIElementRef)app;
                AXUIElementSetMessagingTimeout(element, 0.050f);
                // A task aimed at the already active app is not a takeover.
                if (![AXRead(app, kAXFrontmostAttribute) isEqual:@NO]) continue;
                AXObserverRef observer = NULL;
                if (AXObserverCreate(pids[i], Activated, &observer) != kAXErrorSuccess) continue;
                watches[i] = (FocusWatch){signal, context, pids[i]};
                if (AXObserverAddNotification(observer, element, kAXApplicationActivatedNotification,
                                               &watches[i]) != kAXErrorSuccess) {
                    CFRelease(observer);
                    continue;
                }
                [observers addObject:CFBridgingRelease(observer)];
                CFRunLoopAddSource(CFRunLoopGetCurrent(), AXObserverGetRunLoopSource(observer), mode);
                // Close the race between the initial read and subscription.
                if ([AXRead(app, kAXFrontmostAttribute) isEqual:@YES]) {
                    signal(context, 2, pids[i]);
                    return;
                }
            }
            if (!observers.count || !signal(context, 1, 0)) return;
            while (signal(context, 0, 0)) {
                @autoreleasepool {
                    // Delivery wakes us immediately. The timeout only bounds
                    // teardown after the request (including its last IPC) ends.
                    CFRunLoopRunInMode(mode, 0.025, true);
                }
            }
        } @catch (NSException *error) {
            // Preserve the normal guarded route on unsupported AX providers.
        } @finally {
            for (id observer in observers) {
                CFRunLoopRemoveSource(CFRunLoopGetCurrent(),
                    AXObserverGetRunLoopSource((__bridge AXObserverRef)observer), mode);
            }
        }
    }
}

static double Now(void) { return NSProcessInfo.processInfo.systemUptime; }

static BOOL OtherModal(id app, id window) {
    id focused = AXRead(app, kAXFocusedWindowAttribute);
    return focused && ![focused isEqual:window] && [AXRead(focused, kAXModalAttribute) boolValue];
}

// Read only confirmed static text. Substrings may contain punctuation or
// emoji and are always literal. Control names continue to require equality.
static BOOL StaticTextContains(id node, NSString *needle) {
    id value = AXRead(node, kAXValueAttribute);
    return [value isKindOfClass:NSString.class] &&
        [value rangeOfString:needle options:NSLiteralSearch].location != NSNotFound;
}

// Internal scan states only. A complete miss can be observed. An
// unsupported or incomplete tree returns -12 (read-only no-write miss)
// so Rust can cache that the window should skip native AX scans.
static const int Absent = 2;
static const int PendingEnabled = -11;
static const int UnsupportedTree = -12;
static const NSUInteger MaxScanNodes = 256;

static BOOL IsLeafRole(NSString *role) {
    return [role isEqual:@"AXStaticText"] ||
        [role isEqual:@"AXImage"] ||
        [role isEqual:@"AXTextField"] ||
        [role isEqual:@"AXTextArea"] ||
        [role isEqual:@"AXButton"] ||
        [role isEqual:@"AXCheckBox"] ||
        [role isEqual:@"AXRadioButton"] ||
        [role isEqual:@"AXSlider"] ||
        [role isEqual:@"AXMenuItem"] ||
        [role isEqual:@"AXPopUpButton"] ||
        [role isEqual:@"AXMenuButton"] ||
        [role isEqual:@"AXDisclosureTriangle"];
}

// Only compare identities within this request. Do not keep a target across
// actions. A changed child list invalidates the earlier uniqueness proof.
static int ValidateControl(id app, id window, NSArray *children, CGRect bounds,
                           id match, NSString *role, NSString *name, BOOL mayWait) {
    if (OtherModal(app, window)) return -5;
    NSArray *win = ReadGroup(window, @[@"AXSheets", @"AXChildren", @"AXPosition", @"AXSize", @"AXMinimized"]);
    if (!win) return -7;
    if ([win[0] isKindOfClass:NSArray.class] && [win[0] count]) return -5;
    CGRect now, target;
    if (![win[1] isEqual:children] || !FrameValues(win[2], win[3], &now) || !SameFrame(now, bounds) ||
        [win[4] isEqual:@YES]) return -7;
    BOOL proof = [role isEqual:@"AXStaticText"];
    // AXValue is only fetched after confirming a static text role. Values
    // of editable fields are excluded even when testing the destination.
    NSArray *attrs = ReadGroup(match, @[@"AXRole", @"AXWindow", @"AXPosition", @"AXSize",
        @"AXHidden", @"AXEnabled", @"AXSubrole", @"AXTitle", @"AXDescription"]);
    if (!attrs || ![attrs[0] isEqual:role] || ![attrs[1] isEqual:window]) return -7;
    if ([attrs[4] isEqual:@YES] || [attrs[6] isEqual:@"AXSecureTextField"]) return -6;
    if (!FrameValues(attrs[2], attrs[3], &target) || !CGRectContainsRect(now, target)) return 0;
    if (proof) return StaticTextContains(match, name) ? 1 : 0;
    BOOL scrolling = [role isEqual:@"AXScrollArea"];
    if ((!scrolling || name) && ![attrs[7] isEqual:name] && ![attrs[8] isEqual:name]) return -7;
    // AppKit does not publish AXEnabled on NSScrollView itself. The
    // selected scrollbar must independently confirm its enabled state.
    if (scrolling && ![attrs[5] isKindOfClass:NSNumber.class]) return 1;
    if (![attrs[5] isKindOfClass:NSNumber.class]) return 0;
    return [attrs[5] boolValue] ? 1 : (mayWait ? PendingEnabled : -6);
}

static int Validate(id app, id window, NSArray *children, CGRect bounds,
                    id match, NSString *role, NSString *name) {
    return ValidateControl(app, window, children, bounds, match, role, name, NO);
}

// Only user-specified plain fields participate. Collect identities, not values.
// A second distinct node claiming the same label is permanently ambiguous.
static void IndexField(NSMutableDictionary *fields, id key, id node) {
    if (![key isKindOfClass:NSString.class]) return;
    id previous = fields[key];
    if (!previous || [previous isEqual:node]) return;
    fields[key] = previous == NSNull.null ? node : @NO;
}

// Combine the sheet check, tree walk and exact label search. Each node
// costs one IPC regardless of how many sibling fields share its role.
static int ScanControls(id app, id window, CGRect bounds, NSString *targetRole, NSString *name,
                       double deadline, WriteAllowed allowed, const void *context,
                       id *found, NSArray **writeChildren, NSMutableDictionary *fields) {
    if ([AXRead(window, CFSTR("AXSheets")) count] || OtherModal(app, window)) return -5;
    NSMutableArray *queue = [NSMutableArray arrayWithObject:window];
    NSArray *children = nil;
    id match = nil;
    BOOL proof = [targetRole isEqual:@"AXStaticText"];
    NSArray *keys = proof ? @[@"AXRole", @"AXChildren"] :
                            @[@"AXRole", @"AXChildren", @"AXTitle", @"AXDescription"];
    BOOL unsupported = NO;
    for (NSUInteger i = 0; i < queue.count; i++) {
        if (!allowed(context)) return -4;
        if (Now() > deadline) return 0;
        // Even after a positive proof, check all direct children for sheets.
        if ((unsupported || (proof && match)) && i > children.count) break;
        id node = queue[i];
        AXUIElementSetMessagingTimeout((__bridge AXUIElementRef)node, 0.075f);
        NSArray *attrs = ReadGroup(node, keys);
        NSString *role = attrs[0];
        if ([role isEqual:@"AXSheet"]) return -5;
        if (![role isKindOfClass:NSString.class] || [role isEqual:@"AXWebArea"] ||
            [role isEqual:@"AXTable"] || [role isEqual:@"AXOutline"] || [role isEqual:@"AXBrowser"]) {
            unsupported = YES;
            continue;
        }
        if (unsupported || (proof && match)) continue;
        if ([targetRole isEqual:@"AXScrollArea"] && [role isEqual:targetRole]) {
            if (!name || [attrs[2] isEqual:name] || [attrs[3] isEqual:name]) {
                if (match) return -2;
                match = node;
            }
            continue; // Nested document controls cannot be top-level areas.
        }
        if (i == 0 || !IsLeafRole(role)) {
            if ([attrs[1] isKindOfClass:NSArray.class]) {
                if ([attrs[1] count] > MaxScanNodes - queue.count) { unsupported = YES; continue; }
                [queue addObjectsFromArray:attrs[1]];
                if (i == 0) children = attrs[1];
            } else if (attrs[1] != NSNull.null &&
                       (CFGetTypeID((__bridge CFTypeRef)attrs[1]) != AXValueGetTypeID() ||
                        AXValueGetType((__bridge AXValueRef)attrs[1]) != kAXValueAXErrorType)) return 0;
        }
        if (![role isEqual:targetRole]) continue;
        if (proof) {
            if (StaticTextContains(node, name)) match = node;
        } else if (fields) {
            IndexField(fields, attrs[2], node);
            IndexField(fields, attrs[3], node);
        } else if ([attrs[2] isEqual:name] || [attrs[3] isEqual:name]) {
            if (match) return -2;
            match = node;
        }
    }
    if (unsupported) return UnsupportedTree;
    if (!children || Now() > deadline) return 0;
    if (!fields && !match) return Absent;
    if (writeChildren) {
        *writeChildren = children;
    } else {
        int status = Validate(app, window, children, bounds, match, targetRole, name);
        if (status != 1) return status;
        if (Now() > deadline) return 0;
    }
    if (found) *found = match;
    return 1;
}

static int FindControl(id app, id window, CGRect bounds, NSString *targetRole, NSString *name,
                       double deadline, WriteAllowed allowed, const void *context,
                       id *found, NSArray **writeChildren) {
    int code = ScanControls(app, window, bounds, targetRole, name, deadline, allowed, context,
                            found, writeChildren, nil);
    return code == Absent ? 0 : code;
}

// Prime the two independent system services without touching controls,
// prompting for permission, taking a screenshot or retaining window data.
void wise_ax_prime(bool accessibility) {
    @autoreleasepool {
        if (accessibility) {
            (void)AXIsProcessTrusted();
        } else {
            CFArrayRef windows = CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly, kCGNullWindowID);
            if (windows) CFRelease(windows);
        }
    }
}

static id OpenWindow(pid_t pid, CGWindowID wid, id *app, CGRect *bounds,
                     WriteAllowed allowed, const void *context) {
    if (!AXIsProcessTrusted() || pid <= 0 || !wid) return nil;
    *app = CFBridgingRelease(AXUIElementCreateApplication(pid));
    if (!*app) return nil;
    AXUIElementSetMessagingTimeout((__bridge AXUIElementRef)*app, 0.075f);
    BOOL settling;
    id window = FindWindow(pid, wid, *app, bounds, &settling);
    if (window || !settling || !allowed) return window;

    // AppKit can overshoot the final size while a window opens. Require
    // consecutive exact matches after seeing this, before looking up any
    // controls. No write is issued during this bounded, interruptible wait.
    double deadline = Now() + 0.240;
    id previous = nil;
    while (Now() < deadline && allowed(context)) {
        [NSThread sleepForTimeInterval:1.0 / 60.0];
        if (!allowed(context)) return nil;
        window = FindWindow(pid, wid, *app, bounds, &settling);
        if (!window && !settling) return nil;
        if (window && [previous isEqual:window]) return window;
        previous = window;
    }
    return nil;
}

// On a first screenshot only, reuse the bounded opening-animation
// check. A missing or ambiguous AX window never supplies coordinates.
void wise_ax_prepare_capture(int pid, unsigned int wid, WriteAllowed allowed, const void *context) {
    @autoreleasepool {
        @try {
            id app;
            CGRect bounds;
            if (allowed(context)) (void)OpenWindow(pid, wid, &app, &bounds, allowed, context);
        } @catch (NSException *error) {
            // Independent compositor checks still bracket the capture.
        }
    }
}

static int Perform(pid_t pid, CGWindowID wid, NSString *role, NSString *name, NSString *text, BOOL *sent, WriteAllowed allowed, const void *context) {
    if (!allowed(context)) return -4;
    if (!role.length || !name.length) return 0;
    id app, match;
    NSArray *children;
    CGRect bounds;
    id window = OpenWindow(pid, wid, &app, &bounds, allowed, context);
    if (!window) return allowed(context) ? 0 : -4;
    double deadline = Now() + 0.120;
    int code = FindControl(app, window, bounds, role, name,
                           deadline, allowed, context, &match, &children);
    if (code != 1) return code;
    AXUIElementRef element = (__bridge AXUIElementRef)match;
    BOOL supported;
    if (text) {
        Boolean writable = false;
        supported = AXUIElementIsAttributeSettable(element, kAXValueAttribute, &writable) == kAXErrorSuccess && writable;
    } else {
        CFArrayRef names = NULL;
        AXError status = AXUIElementCopyActionNames(element, &names);
        NSArray *actions = CFBridgingRelease(names);
        supported = status == kAXErrorSuccess && [actions containsObject:@"AXPress"];
    }
    // Check *after* querying the capability. A sheet, relabel or control
    // replacement can occur during those IPCs. Never recycle a stale match.
    code = Validate(app, window, children, bounds, match, role, name);
    if (code != 1) return code;
    // Disabled or protected controls are terminal even if the capability
    // lookup also failed. A simple unsupported action may use the driver.
    if (!supported || Now() > deadline) return 0;
    // AXPress can synchronously animate. Do not use the lookup timeout for a write.
    if (AXUIElementSetMessagingTimeout(element, 1.5f) != kAXErrorSuccess) return 0;
    if (!allowed(context)) return -4;
    *sent = YES;
    if (text) {
        if (AXUIElementSetAttributeValue(element, kAXValueAttribute, (__bridge CFStringRef)text)) return -1;
        return [AXRead(match, kAXValueAttribute) isEqual:text] ? 1 : -3;
    }
    return AXUIElementPerformAction(element, kAXPressAction) == kAXErrorSuccess ? 1 : -1;
}

int wise_ax_perform(int pid, unsigned int wid, const char *roleName, const char *label, const char *value, WriteAllowed allowed, const void *context) {
    @autoreleasepool {
        BOOL sent = NO;
        @try {
            NSString *role = roleName ? [NSString stringWithUTF8String:roleName] : (value ? @"AXTextField" : @"AXButton");
            NSString *name = label ? [NSString stringWithUTF8String:label] : nil;
            NSString *text = value ? [NSString stringWithUTF8String:value] : nil;
            if (!role.length || !name.length || (value && !text)) return 0;
            return Perform(pid, wid, role, name, text, &sent, allowed, context);
        } @catch (NSException *error) {
            return sent ? -1 : 0;
        }
    }
}

// Execute a contiguous prefix of plain AXTextField assignments over one shared
// window/tree scan. Every write independently re-checks the cancellation permit,
// live window geometry/children/sheet guards, writability and exact read-back.
// Returning 0 with *completed > 0 preserves the committed prefix and lets the
// caller re-scan cleanly for the remaining suffix without replaying writes.
int wise_ax_perform_fields(int pid, unsigned int wid, const char *const *labels,
                           const char *const *values, size_t count, size_t *completed,
                           WriteAllowed allowed, const void *context) {
    if (!completed) return 0;
    *completed = 0;
    if (!labels || !values || count < 2 || count > 32) return 0;
    @autoreleasepool {
        BOOL sentCurrent = NO;
        @try {
            if (!allowed(context)) return -4;
            NSMutableDictionary *fields = [NSMutableDictionary dictionaryWithCapacity:count];
            NSMutableArray<NSString *> *nameList = [NSMutableArray arrayWithCapacity:count];
            NSMutableArray<NSString *> *valueList = [NSMutableArray arrayWithCapacity:count];
            for (size_t i = 0; i < count; i++) {
                NSString *key = labels[i] ? [NSString stringWithUTF8String:labels[i]] : nil;
                NSString *val = values[i] ? [NSString stringWithUTF8String:values[i]] : nil;
                if (!key.length || !val) return 0;
                [nameList addObject:key];
                [valueList addObject:val];
                if (!fields[key]) fields[key] = NSNull.null;
            }
            id app;
            CGRect bounds;
            id window = OpenWindow(pid, wid, &app, &bounds, allowed, context);
            if (!window) return allowed(context) ? 0 : -4;
            double deadline = Now() + fmin(0.320, 0.120 + 0.025 * (double)count);
            NSArray *children = nil;
            int code = ScanControls(app, window, bounds, @"AXTextField", nil, deadline,
                                    allowed, context, NULL, &children, fields);
            if (code != 1) return code;
            for (size_t i = 0; i < count; i++) {
                sentCurrent = NO;
                if (!allowed(context)) return -4;
                if (Now() > deadline) return 0;
                NSString *name = nameList[i];
                NSString *text = valueList[i];
                id node = fields[name];
                if (!node || node == NSNull.null) return 0;
                if ([node isEqual:@NO]) return -2;
                AXUIElementRef element = (__bridge AXUIElementRef)node;
                Boolean writable = false;
                BOOL supported = AXUIElementIsAttributeSettable(element, kAXValueAttribute, &writable) == kAXErrorSuccess && writable;
                code = Validate(app, window, children, bounds, node, @"AXTextField", name);
                if (code != 1) {
                    // After a prior write succeeded, structural drift (-7) or off-bounds (0)
                    // may simply mean the app updated its layout; hand back the suffix cleanly.
                    if (*completed > 0 && (code == -7 || code == 0)) return 0;
                    return code;
                }
                if (!supported || Now() > deadline) return 0;
                if (AXUIElementSetMessagingTimeout(element, 1.5f) != kAXErrorSuccess) return 0;
                if (!allowed(context)) return -4;
                sentCurrent = YES;
                if (AXUIElementSetAttributeValue(element, kAXValueAttribute, (__bridge CFStringRef)text) != kAXErrorSuccess) {
                    return -1;
                }
                if (![AXRead(node, kAXValueAttribute) isEqual:text]) {
                    return -3;
                }
                sentCurrent = NO;
                *completed = i + 1;
            }
            return 1;
        } @catch (NSException *error) {
            return sentCurrent ? -1 : 0;
        }
    }
}

// The driver's compact tree can omit disabled controls entirely. Only
// return exclusion bits for names supplied by the caller. Never read values
// or supply coordinates from this second observation.
uint64_t wise_ax_excluded(int pid, unsigned int wid, const char *const *labels, size_t count) {
    if (!count || count > 64 || !labels) return 0;
    @autoreleasepool {
        uint64_t excluded = 0;
        @try {
            double deadline = Now() + 0.045;
            id app;
            CGRect bounds;
            id window = OpenWindow(pid, wid, &app, &bounds, NULL, NULL);
            if (!window || Now() >= deadline) return 0;
            if ([AXRead(window, CFSTR("AXSheets")) count] || OtherModal(app, window)) return UINT64_MAX;
            NSMutableDictionary<NSString *, NSNumber *> *bits = [NSMutableDictionary dictionary];
            for (size_t i = 0; i < count; ++i) {
                NSString *key = [[NSString stringWithUTF8String:labels[i]] lowercaseString];
                if (key.length) bits[key] = @([bits[key] unsignedLongLongValue] | (UINT64_C(1) << i));
            }
            NSArray *keys = @[@"AXRole", @"AXChildren", @"AXTitle", @"AXDescription",
                              @"AXEnabled", @"AXHidden", @"AXSubrole"];
            NSMutableArray *queue = [NSMutableArray arrayWithObject:window];
            for (NSUInteger i = 0; i < queue.count && Now() < deadline; ++i) {
                id node = queue[i];
                AXUIElementSetMessagingTimeout((__bridge AXUIElementRef)node, 0.035f);
                NSArray *attrs = ReadGroup(node, keys);
                if (!attrs) continue;
                if ([attrs[0] isEqual:@"AXSheet"]) return UINT64_MAX;
                if ([attrs[1] isKindOfClass:NSArray.class]) {
                    NSUInteger n = MIN([attrs[1] count], 128 - queue.count);
                    if (n) [queue addObjectsFromArray:[attrs[1] subarrayWithRange:NSMakeRange(0, n)]];
                }
                if (![attrs[4] isEqual:@NO] && ![attrs[5] isEqual:@YES] &&
                    ![attrs[6] isEqual:@"AXSecureTextField"]) continue;
                for (NSUInteger k = 2; k <= 3; k++) {
                    if ([attrs[k] isKindOfClass:NSString.class]) {
                        excluded |= [bits[[attrs[k] lowercaseString]] unsignedLongLongValue];
                    }
                }
            }
        } @catch (NSException *error) { /* Preserve any known exclusions. */ }
        return excluded;
    }
}

// Top-level scroll areas own their document. Never enumerate potentially
// unbounded rows just to find the area's own standard scrollbar.
static int ReadScroll(id app, id window, CGRect bounds, NSArray *children,
                      id area, NSString *name, BOOL horizontal, id *bar, double *fraction) {
    int code = Validate(app, window, children, bounds, area, @"AXScrollArea", name);
    if (code != 1) return code;
    id current = AXRead(area, horizontal ? kAXHorizontalScrollBarAttribute : kAXVerticalScrollBarAttribute);
    if (!current || CFGetTypeID((__bridge CFTypeRef)current) != AXUIElementGetTypeID()) return 0;
    if (*bar && ![*bar isEqual:current]) return -7;
    NSArray *attrs = ReadGroup(current, @[@"AXRole", @"AXWindow", @"AXOrientation",
        @"AXEnabled", @"AXParent", @"AXValue", @"AXMinValue", @"AXMaxValue"]);
    if (![attrs[0] isEqual:@"AXScrollBar"] || ![attrs[1] isEqual:window] ||
        ![attrs[2] isEqual:(horizontal ? @"AXHorizontalOrientation" : @"AXVerticalOrientation")]) return -7;
    // An overlay scroller reports AXHidden when its thumb fades out. The
    // scroll area must itself be visible, and the bar attached and enabled.
    if (![attrs[4] isEqual:area]) return -7;
    if (![attrs[3] isEqual:@YES]) return -6;
    // NSScroller may omit min/max. Reject non-normalized ranges and NaN.
    if (([attrs[6] isKindOfClass:NSNumber.class] && ![attrs[6] isEqual:@0]) ||
        ([attrs[7] isKindOfClass:NSNumber.class] && ![attrs[7] isEqual:@1]) ||
        ![attrs[5] isKindOfClass:NSNumber.class]) return 0;
    double value = [attrs[5] doubleValue];
    if (!isfinite(value) || value < 0 || value > 1) return 0;
    *bar = current;
    *fraction = value;
    return 1;
}

// Use the display containing the target window's center, not the display
// containing the user's pointer. Variable-rate modes may report zero Hz.
static double ScrollSampleRate(CGRect bounds) {
    CGDirectDisplayID display;
    uint32_t count = 0;
    CGPoint center = CGPointMake(CGRectGetMidX(bounds), CGRectGetMidY(bounds));
    if (CGGetDisplaysWithPoint(center, 1, &display, &count) != kCGErrorSuccess || !count) return 60;
    CGDisplayModeRef mode = CGDisplayCopyDisplayMode(display);
    if (!mode) return 60;
    double hz = CGDisplayModeGetRefreshRate(mode);
    CGDisplayModeRelease(mode);
    return isfinite(hz) && hz >= 24 ? fmin(hz, 120) : 60;
}

int wise_ax_scroll_to(int pid, unsigned int wid, const char *label, bool horizontal,
                      double percent, unsigned int durationMs, WriteAllowed allowed, const void *context) {
    @autoreleasepool {
        BOOL sent = NO;
        @try {
            if (!allowed(context)) return -4;
            if (!isfinite(percent) || percent < 0 || percent > 100 || durationMs > 10000) return 0;
            NSString *name = label ? [NSString stringWithUTF8String:label] : nil;
            if (label && !name.length) return 0;
            id app, area, bar = nil;
            NSArray *children;
            CGRect bounds;
            id window = OpenWindow(pid, wid, &app, &bounds, allowed, context);
            if (!window) return allowed(context) ? 0 : -4;
            double deadline = Now() + 0.180;
            int code = FindControl(app, window, bounds, @"AXScrollArea", name, deadline,
                                   allowed, context, &area, &children);
            if (code != 1) return code;
            double initial;
            code = ReadScroll(app, window, bounds, children, area, name, horizontal, &bar, &initial);
            if (code != 1) return code;
            if (!allowed(context)) return -4;
            double target = percent / 100.0;
            const double tolerance = 0.0005; // allow fractional pixel rounding
            if (initial == target || (target > 0 && target < 1 && fabs(initial - target) <= tolerance)) return 2;
            AXUIElementRef element = (__bridge AXUIElementRef)bar;
            Boolean settable = false;
            if (AXUIElementIsAttributeSettable(element, kAXValueAttribute, &settable) != kAXErrorSuccess ||
                !settable || Now() > deadline) return 0;
            double rate = durationMs ? ScrollSampleRate(bounds) : 0;
            double start = Now(), duration = durationMs / 1000.0, previous = initial;
            for (;;) {
                @autoreleasepool {
                    double t = 1;
                    if (durationMs) {
                        // Sample in monotonic time. Skip overdue frames, never replay
                        // a burst of stale positions after a slow accessibility call.
                        double next = (floor((Now() - start) * rate) + 1) / rate;
                        double wait = start + fmin(duration, next) - Now();
                        if (wait > 0) [NSThread sleepForTimeInterval:wait];
                        if (!allowed(context)) return -4;
                        double observed;
                        code = ReadScroll(app, window, bounds, children, area, name, horizontal, &bar, &observed);
                        if (code != 1) return sent ? -1 : code;
                        if (fabs(observed - previous) > tolerance) return -9;
                        t = fmin(1.0, (Now() - start) / duration);
                    }
                    // Minimum-jerk interpolation gives zero velocity and
                    // acceleration at both ends. Always send the exact endpoint.
                    double eased = t*t*t*(10.0 + t*(-15.0 + 6.0*t));
                    double value = t >= 1 ? target : initial + (target-initial)*eased;
                    if (t < 1 && fabs(value - previous) < tolerance) continue;
                    if (!allowed(context)) return -4;
                    sent = YES;
                    if (AXUIElementSetAttributeValue(element, kAXValueAttribute,
                        (__bridge CFTypeRef)@(value)) != kAXErrorSuccess) return -1;
                    previous = value;
                    if (t >= 1) break;
                }
            }
            double final;
            if (ReadScroll(app, window, bounds, children, area, name, horizontal, &bar, &final) != 1 ||
                fabs(final - target) > tolerance) return -1;
            return 1;
        } @catch (NSException *error) {
            return sent ? -1 : 0;
        }
    }
}

// A blind toggle is unsafe on retry. Read a binary AXValue immediately
// before AXPress and verify the very same object afterwards. A mixed
// state, an unavailable value or an uncertain write must never be replayed.
static int CheckedValue(id match) {
    id value = AXRead(match, kAXValueAttribute);
    if (![value isKindOfClass:NSNumber.class]) return -1;
    if ([value isEqualToNumber:@0]) return 0;
    if ([value isEqualToNumber:@1]) return 1;
    return -1;
}

int wise_ax_set_checked(int pid, unsigned int wid, const char *label, bool checked,
                        WriteAllowed allowed, const void *context) {
    @autoreleasepool {
        BOOL sent = NO;
        @try {
            if (!allowed(context)) return -4;
            NSString *name = [NSString stringWithUTF8String:label];
            if (!name.length) return 0;
            id app, match;
            NSArray *children;
            CGRect bounds;
            id window = OpenWindow(pid, wid, &app, &bounds, allowed, context);
            if (!window) return allowed(context) ? 0 : -4;
            double deadline = Now() + 0.120;
            int code = FindControl(app, window, bounds, @"AXCheckBox", name, deadline,
                                   allowed, context, &match, &children);
            if (code != 1) return code;
            AXUIElementRef element = (__bridge AXUIElementRef)match;
            CFArrayRef raw = NULL;
            AXError status = AXUIElementCopyActionNames(element, &raw);
            NSArray *actions = CFBridgingRelease(raw);
            code = Validate(app, window, children, bounds, match, @"AXCheckBox", name);
            if (code != 1) return code;
            int before = CheckedValue(match);
            if (!allowed(context)) return -4;
            if (before < 0) return -8;
            if (Now() > deadline) return 0;
            if (before == (int)checked) return 2;
            if (status != kAXErrorSuccess || ![actions containsObject:@"AXPress"]) return 0;
            if (AXUIElementSetMessagingTimeout(element, 1.5f) != kAXErrorSuccess) return 0;
            if (!allowed(context)) return -4;
            sent = YES;
            if (AXUIElementPerformAction(element, kAXPressAction) != kAXErrorSuccess) return -1;
            if (CheckedValue(match) != (int)checked) return -3;
            return Validate(app, window, children, bounds, match, @"AXCheckBox", name) == 1 ? 1 : -1;
        } @catch (NSException *error) {
            return sent ? -1 : 0;
        }
    }
}

// A null output probes only the destination. Never read its previous value.
int wise_ax_field(int pid, unsigned int wid, const char *label, unsigned char *output,
                  size_t capacity, size_t *length, WriteAllowed allowed, const void *context) {
    @autoreleasepool {
        @try {
            id app, match;
            CGRect bounds;
            id window = OpenWindow(pid, wid, &app, &bounds, allowed, context);
            if (!window) return 0;
            int code = FindControl(app, window, bounds, @"AXTextField", [NSString stringWithUTF8String:label],
                                   Now() + 0.120, allowed, context, &match, NULL);
            if (code != 1) return code;
            if (!allowed(context)) return -4;
            if (!output) return 1;
            id value = AXRead(match, kAXValueAttribute);
            if (![value isKindOfClass:NSString.class] || [value length] > capacity) return -6;
            NSData *bytes = [value dataUsingEncoding:NSUTF8StringEncoding];
            if (!bytes || bytes.length > capacity) return -6;
            *length = bytes.length;
            if (*length) memcpy(output, bytes.bytes, *length);
            return 1;
        } @catch (NSException *error) { return 0; }
    }
}

// Only a wake-up hint. Always prove the condition again on the pinned window.
static void Changed(AXObserverRef observer, AXUIElementRef element, CFStringRef notification, void *context) {
    (void)observer;
    (void)element;
    (void)notification;
    *(bool *)context = true;
}

// A known mismatch must not fall back to a less specific selector. Observe
// only this field. Apps that omit notifications still get bounded rechecks.
static int AwaitField(int pid, id app, id window, CGRect bounds, NSArray *children,
                      id node, NSString *name, NSString *needle, double deadline,
                      WriteAllowed allowed, const void *context) {
    AXObserverRef observer = NULL;
    CFStringRef mode = CFSTR("WiseAXField");
    bool changed = true; // Recheck after subscribing to close the lost-wakeup race.
    bool registered = false;
    @try {
        if (AXObserverCreate(pid, Changed, &observer) == kAXErrorSuccess &&
            AXObserverAddNotification(observer, (__bridge AXUIElementRef)node,
                kAXValueChangedNotification, &changed) == kAXErrorSuccess) {
            CFRunLoopAddSource(CFRunLoopGetCurrent(), AXObserverGetRunLoopSource(observer), mode);
            registered = true;
        }
        double next = 0, delay = 0.032;
        while (Now() < deadline) {
            @autoreleasepool {
                if (!allowed(context)) return -4;
                if (changed || Now() >= next) {
                    changed = false;
                    int code = Validate(app, window, children, bounds, node, @"AXTextField", name);
                    if (code != 1) return code ? code : -7;
                    NSString *value = AXRead(node, kAXValueAttribute);
                    if (![value isKindOfClass:NSString.class]) return -7;
                    if ([value rangeOfString:needle options:NSLiteralSearch].location != NSNotFound) {
                        // Check uniqueness and identity again after any asynchronous change.
                        id current = nil;
                        code = FindControl(app, window, bounds, @"AXTextField", name, deadline,
                                           allowed, context, &current, NULL);
                        if (code != 1) return code ? code : -7;
                        if (![current isEqual:node]) return -7;
                        value = AXRead(current, kAXValueAttribute);
                        if ([value isKindOfClass:NSString.class] && Now() <= deadline &&
                            [value rangeOfString:needle options:NSLiteralSearch].location != NSNotFound)
                            return 1;
                    }
                    next = Now() + delay;
                    delay = fmin(delay * 2, 0.200);
                }
                double wait = fmin(0.016, fmin(next, deadline) - Now());
                if (wait > 0) {
                    if (registered) CFRunLoopRunInMode(mode, wait, true);
                    else [NSThread sleepForTimeInterval:wait];
                }
            }
        }
        return -10;
    } @catch (NSException *error) { return -7; }
    @finally {
        if (observer) {
            if (registered) CFRunLoopRemoveSource(CFRunLoopGetCurrent(), AXObserverGetRunLoopSource(observer), mode);
            CFRelease(observer);
        }
    }
}

// Prove a contiguous prefix of positive assertions on one live window.
// Return 0 for a read-only miss, or a negative status for a terminal error.
// Each value is compared locally and never crosses the bridge.
int wise_ax_check_fields(int pid, unsigned int wid, const char *const *labels,
                         const char *const *needles, size_t count, size_t *verified, unsigned int budgetMs,
                         WriteAllowed allowed, const void *context) {
    if (!verified) return 0;
    *verified = 0;
    if (!labels || !needles || !count || count > 32) return 0;
    @autoreleasepool {
        @try {
            if (!allowed(context)) return -4;
            double until = Now() + budgetMs / 1000.0;
            double deadline = fmin(until, Now() + 0.120);
            NSMutableDictionary *fields = [NSMutableDictionary dictionaryWithCapacity:count];
            for (size_t i = 0; i < count; i++) {
                NSString *key = [NSString stringWithUTF8String:labels[i]];
                if (!key.length) return 0;
                fields[key] = NSNull.null;
            }
            id app;
            CGRect bounds;
            id window = OpenWindow(pid, wid, &app, &bounds, NULL, NULL);
            if (!window) return 0;
            NSArray *children;
            int code = ScanControls(app, window, bounds, @"AXTextField", nil, deadline,
                                    allowed, context, NULL, &children, fields);
            if (code != 1) return code;
            for (size_t i = 0; i < count; i++) {
                if (!allowed(context)) return -4;
                if (Now() >= deadline) return 0;
                NSString *name = [NSString stringWithUTF8String:labels[i]];
                NSString *needle = [NSString stringWithUTF8String:needles[i]];
                id node = fields[name];
                if (!node || node == NSNull.null || !needle.length) return 0;
                if ([node isEqual:@NO]) return -2;
                code = Validate(app, window, children, bounds, node, @"AXTextField", name);
                if (code != 1) return code;
                if (!allowed(context)) return -4;
                NSString *value = AXRead(node, kAXValueAttribute);
                if (![value isKindOfClass:NSString.class] || Now() > deadline) return 0;
                if ([value rangeOfString:needle options:NSLiteralSearch].location == NSNotFound) {
                    // Finish this prefix first. The next field gets its own full deadline.
                    if (i) return 0;
                    code = AwaitField(pid, app, window, bounds, children, node, name, needle,
                                      until, allowed, context);
                    if (code != 1) return code;
                    *verified = 1;
                    return count == 1 ? 1 : 0; // Discard the old index after waiting.
                }
                *verified = i + 1;
            }
            return 1;
        } @catch (NSException *error) { return 0; }
    }
}

// A known disabled control may become ready during the wait. A protected
// field, modal window or ambiguous match can never become a positive proof.
static int ProbeCondition(id app, id window, CGRect bounds, NSString *role, NSString *name,
                          double deadline, WriteAllowed allowed, const void *context) {
    id match;
    NSArray *children;
    int code = ScanControls(app, window, bounds, role, name, deadline, allowed, context,
                            &match, &children, nil);
    if (code != 1) return code;
    code = ValidateControl(app, window, children, bounds, match, role, name, YES);
    if (!allowed(context)) return -4;
    return code == 1 && Now() > deadline ? 0 : code;
}

int wise_ax_confirm(int pid, unsigned int wid, const char *roleName, const char *text,
                    unsigned int budgetMs, WriteAllowed allowed, const void *context) {
    @autoreleasepool {
        AXObserverRef observer = NULL;
        CFStringRef mode = CFSTR("WiseAXConfirm");
        bool changed = false, registered = false, disabled = false;
        @try {
            if (!allowed(context)) return -4;
            if (!budgetMs) return 0;
            double start = Now(), limit = start + budgetMs / 1000.0;
            double deadline = start + fmin(0.160, budgetMs / 4000.0);
            NSString *role = [NSString stringWithUTF8String:roleName];
            NSString *name = [NSString stringWithUTF8String:text];
            id app;
            CGRect bounds;
            id window = OpenWindow(pid, wid, &app, &bounds, NULL, NULL);
            if (!window) return 0;
            int code = ProbeCondition(app, window, bounds, role, name, deadline, allowed, context);
            if (code == PendingEnabled) {
                disabled = true;
                deadline = limit;
            } else if (code != Absent) return code;
            if (Now() >= deadline) return disabled ? -6 : 0;
            if (AXObserverCreate(pid, Changed, &observer) == kAXErrorSuccess) {
                for (NSString *event in @[@"AXTitleChanged", @"AXValueChanged", @"AXLayoutChanged", @"AXCreated"]) {
                    if (AXObserverAddNotification(observer, (__bridge AXUIElementRef)app,
                            (__bridge CFStringRef)event, &changed) == kAXErrorSuccess) registered = true;
                }
                if (registered) CFRunLoopAddSource(CFRunLoopGetCurrent(), AXObserverGetRunLoopSource(observer), mode);
            }
            if (!registered && !disabled) return 0;
            // Recheck after subscription to close the lost-wakeup race.
            // Coalesce event bursts and back off when notifications are absent.
            double recheck = 0, earliest = 0, delay = 0.040;
            while (Now() < deadline) {
                @autoreleasepool {
                    if (!allowed(context)) return -4;
                    double now = Now();
                    if ((changed && now >= earliest) || now >= recheck) {
                        changed = false;
                        code = ProbeCondition(app, window, bounds, role, name,
                                              fmin(deadline, now + 0.160), allowed, context);
                        if (code == PendingEnabled) {
                            disabled = true;
                            deadline = limit;
                        } else if (code != Absent) {
                            return disabled && !code ? -7 : code;
                        }
                        earliest = Now() + 0.008;
                        recheck = Now() + delay;
                        delay = fmin(0.200, delay * 2);
                    }
                    double wake = fmin(deadline, changed ? earliest : recheck);
                    double wait = fmin(wake - Now(), 0.016);
                    if (wait > 0) {
                        if (registered) CFRunLoopRunInMode(mode, wait, true);
                        else [NSThread sleepForTimeInterval:wait];
                    }
                }
            }
            return disabled ? -6 : 0;
        } @catch (NSException *error) { return disabled ? -7 : 0; }
        @finally {
            if (observer) {
                if (registered) CFRunLoopRemoveSource(CFRunLoopGetCurrent(), AXObserverGetRunLoopSource(observer), mode);
                CFRelease(observer);
            }
        }
    }
}

// Unified heterogeneous multi-action AX transaction over a single window + BFS scan.
// Ops: 1 = SetValue, 2 = SetChecked (value "1"/"0"), 3 = Press.
// Returning 0 or UnsupportedTree (-12) with *completed == 0 guarantees no write was sent.
typedef struct {
    int op;
    const char *role;
    const char *label;
    const char *value;
} WiseAxPlanStep;

static void IndexMultiControl(NSMutableDictionary *controls, NSString *role, id key, id node) {
    if (![key isKindOfClass:NSString.class]) return;
    NSString *lookupKey = [NSString stringWithFormat:@"%@\x1f%@", role, key];
    id previous = controls[lookupKey];
    if (!previous || [previous isEqual:node]) return;
    controls[lookupKey] = previous == NSNull.null ? node : @NO;
}

static int ScanMultiRoleControls(id app, id window, CGRect bounds, NSSet<NSString *> *wantedRoles,
                                 NSMutableDictionary *controls, double deadline,
                                 WriteAllowed allowed, const void *context,
                                 NSArray **writeChildren) {
    if ([AXRead(window, CFSTR("AXSheets")) count] || OtherModal(app, window)) return -5;
    NSMutableArray *queue = [NSMutableArray arrayWithObject:window];
    NSArray *children = nil;
    NSArray *keys = @[@"AXRole", @"AXChildren", @"AXTitle", @"AXDescription"];
    BOOL unsupported = NO;
    for (NSUInteger i = 0; i < queue.count; i++) {
        if (!allowed(context)) return -4;
        if (Now() > deadline) return 0;
        if (unsupported && i > children.count) break;
        id node = queue[i];
        AXUIElementSetMessagingTimeout((__bridge AXUIElementRef)node, 0.075f);
        NSArray *attrs = ReadGroup(node, keys);
        NSString *role = attrs[0];
        if ([role isEqual:@"AXSheet"]) return -5;
        if (![role isKindOfClass:NSString.class] || [role isEqual:@"AXWebArea"] ||
            [role isEqual:@"AXTable"] || [role isEqual:@"AXOutline"] || [role isEqual:@"AXBrowser"]) {
            unsupported = YES;
            continue;
        }
        if (unsupported) continue;
        if (i == 0 || !IsLeafRole(role)) {
            if ([attrs[1] isKindOfClass:NSArray.class]) {
                if ([attrs[1] count] > MaxScanNodes - queue.count) { unsupported = YES; continue; }
                [queue addObjectsFromArray:attrs[1]];
                if (i == 0) children = attrs[1];
            } else if (attrs[1] != NSNull.null &&
                       (CFGetTypeID((__bridge CFTypeRef)attrs[1]) != AXValueGetTypeID() ||
                        AXValueGetType((__bridge AXValueRef)attrs[1]) != kAXValueAXErrorType)) return 0;
        }
        if ([wantedRoles containsObject:role]) {
            IndexMultiControl(controls, role, attrs[2], node);
            IndexMultiControl(controls, role, attrs[3], node);
        }
    }
    if (unsupported) return UnsupportedTree;
    if (!children || Now() > deadline) return 0;
    *writeChildren = children;
    return 1;
}

int wise_ax_perform_plan(int pid, unsigned int wid, const WiseAxPlanStep *steps,
                         size_t count, size_t *completed, uint64_t *changedMask,
                         WriteAllowed allowed, const void *context) {
    if (!completed || !changedMask) return 0;
    *completed = 0;
    *changedMask = 0;
    if (!steps || count < 1 || count > 32) return 0;
    @autoreleasepool {
        BOOL sentCurrent = NO;
        @try {
            if (!allowed(context)) return -4;
            NSMutableDictionary *controls = [NSMutableDictionary dictionaryWithCapacity:count];
            NSMutableSet<NSString *> *wantedRoles = [NSMutableSet setWithCapacity:4];
            NSMutableArray<NSString *> *roles = [NSMutableArray arrayWithCapacity:count];
            NSMutableArray<NSString *> *labels = [NSMutableArray arrayWithCapacity:count];
            NSMutableArray *values = [NSMutableArray arrayWithCapacity:count];
            for (size_t i = 0; i < count; i++) {
                const WiseAxPlanStep *s = &steps[i];
                if (s->op < 1 || s->op > 3 || !s->role || !s->label) return 0;
                NSString *role = [NSString stringWithUTF8String:s->role];
                NSString *label = [NSString stringWithUTF8String:s->label];
                if (!role.length || !label.length) return 0;
                id valObj = NSNull.null;
                if (s->op == 1 || s->op == 2) {
                    if (!s->value) return 0;
                    NSString *val = [NSString stringWithUTF8String:s->value];
                    if (!val) return 0;
                    if (s->op == 2 && ![val isEqualToString:@"0"] && ![val isEqualToString:@"1"]) return 0;
                    valObj = val;
                }
                [wantedRoles addObject:role];
                [roles addObject:role];
                [labels addObject:label];
                [values addObject:valObj];
                NSString *lookupKey = [NSString stringWithFormat:@"%@\x1f%@", role, label];
                if (!controls[lookupKey]) controls[lookupKey] = NSNull.null;
            }
            id app;
            CGRect bounds;
            id window = OpenWindow(pid, wid, &app, &bounds, allowed, context);
            if (!window) return allowed(context) ? 0 : -4;
            double deadline = Now() + fmin(0.450, 0.140 + 0.030 * (double)count);
            NSArray *children = nil;
            int code = ScanMultiRoleControls(app, window, bounds, wantedRoles, controls,
                                             deadline, allowed, context, &children);
            if (code != 1) return code;
            for (size_t i = 0; i < count; i++) {
                sentCurrent = NO;
                if (!allowed(context)) return -4;
                if (Now() > deadline) return 0;
                int op = steps[i].op;
                NSString *role = roles[i];
                NSString *label = labels[i];
                NSString *lookupKey = [NSString stringWithFormat:@"%@\x1f%@", role, label];
                id node = controls[lookupKey];
                if (!node || node == NSNull.null) return 0;
                if ([node isEqual:@NO]) return -2;
                AXUIElementRef element = (__bridge AXUIElementRef)node;
                if (op == 1) {
                    NSString *text = values[i];
                    Boolean writable = false;
                    BOOL supported = AXUIElementIsAttributeSettable(element, kAXValueAttribute, &writable) == kAXErrorSuccess && writable;
                    code = Validate(app, window, children, bounds, node, role, label);
                    if (code != 1) {
                        if (*completed > 0 && (code == -7 || code == 0)) return 0;
                        return code;
                    }
                    if (!supported || Now() > deadline) return 0;
                    if (AXUIElementSetMessagingTimeout(element, 1.5f) != kAXErrorSuccess) return 0;
                    if (!allowed(context)) return -4;
                    sentCurrent = YES;
                    if (AXUIElementSetAttributeValue(element, kAXValueAttribute, (__bridge CFStringRef)text) != kAXErrorSuccess) {
                        return -1;
                    }
                    if (![AXRead(node, kAXValueAttribute) isEqual:text]) {
                        return -3;
                    }
                    *changedMask |= (UINT64_C(1) << i);
                } else if (op == 2) {
                    int desired = [values[i] isEqualToString:@"1"] ? 1 : 0;
                    CFArrayRef raw = NULL;
                    AXError status = AXUIElementCopyActionNames(element, &raw);
                    NSArray *actions = CFBridgingRelease(raw);
                    code = Validate(app, window, children, bounds, node, role, label);
                    if (code != 1) {
                        if (*completed > 0 && (code == -7 || code == 0)) return 0;
                        return code;
                    }
                    int before = CheckedValue(node);
                    if (!allowed(context)) return -4;
                    if (before < 0) return -8;
                    if (Now() > deadline) return 0;
                    if (before != desired) {
                        if (status != kAXErrorSuccess || ![actions containsObject:@"AXPress"]) return 0;
                        if (AXUIElementSetMessagingTimeout(element, 1.5f) != kAXErrorSuccess) return 0;
                        if (!allowed(context)) return -4;
                        sentCurrent = YES;
                        if (AXUIElementPerformAction(element, kAXPressAction) != kAXErrorSuccess) return -1;
                        if (CheckedValue(node) != desired) return -3;
                        if (Validate(app, window, children, bounds, node, role, label) != 1) return -1;
                        *changedMask |= (UINT64_C(1) << i);
                    }
                } else {
                    CFArrayRef raw = NULL;
                    AXError status = AXUIElementCopyActionNames(element, &raw);
                    NSArray *actions = CFBridgingRelease(raw);
                    code = Validate(app, window, children, bounds, node, role, label);
                    if (code != 1) {
                        if (*completed > 0 && (code == -7 || code == 0)) return 0;
                        return code;
                    }
                    if (status != kAXErrorSuccess || ![actions containsObject:@"AXPress"] || Now() > deadline) return 0;
                    if (AXUIElementSetMessagingTimeout(element, 1.5f) != kAXErrorSuccess) return 0;
                    if (!allowed(context)) return -4;
                    sentCurrent = YES;
                    if (AXUIElementPerformAction(element, kAXPressAction) != kAXErrorSuccess) return -1;
                    *changedMask |= (UINT64_C(1) << i);
                }
                sentCurrent = NO;
                *completed = i + 1;
            }
            return 1;
        } @catch (NSException *error) {
            return sentCurrent ? -1 : 0;
        }
    }
}

static NSString *NormalizeMenuLabel(NSString *raw) {
    NSString *trimmed = [raw stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if ([trimmed hasSuffix:@"..."]) {
        trimmed = [[trimmed substringToIndex:trimmed.length - 3] stringByAppendingString:@"…"];
    }
    return [trimmed lowercaseString];
}

// Direct AXMenuBar invocation avoiding AppleScript/System Events startup overhead.
// Returns 1 on success, 0 on clean pre-write miss (safe to delegate to driver),
// and negative codes for terminal/ambiguous/disabled/post-write errors.
int wise_ax_invoke_menu(int pid, const char *const *path, size_t count,
                        WriteAllowed allowed, const void *context) {
    @autoreleasepool {
        BOOL sent = NO;
        @try {
            if (!AXIsProcessTrusted() || pid <= 0 || !path || count < 2 || count > 8) return 0;
            if (!allowed(context)) return -4;
            NSMutableArray<NSString *> *segments = [NSMutableArray arrayWithCapacity:count];
            for (size_t i = 0; i < count; i++) {
                if (!path[i]) return 0;
                NSString *seg = [NSString stringWithUTF8String:path[i]];
                if (!seg.length) return 0;
                [segments addObject:NormalizeMenuLabel(seg)];
            }
            id app = CFBridgingRelease(AXUIElementCreateApplication(pid));
            if (!app) return 0;
            AXUIElementSetMessagingTimeout((__bridge AXUIElementRef)app, 0.075f);
            id focused = AXRead(app, kAXFocusedWindowAttribute);
            if (focused && ([AXRead(focused, kAXModalAttribute) boolValue] ||
                            [AXRead(focused, CFSTR("AXSheets")) count])) {
                return 0;
            }
            id menuBar = AXRead(app, kAXMenuBarAttribute);
            if (!menuBar || CFGetTypeID((__bridge CFTypeRef)menuBar) != AXUIElementGetTypeID()) return 0;
            id currentContainer = menuBar;
            for (size_t i = 0; i < count; i++) {
                if (!allowed(context)) return -4;
                AXUIElementSetMessagingTimeout((__bridge AXUIElementRef)currentContainer, 0.075f);
                NSArray *items = AXRead(currentContainer, kAXChildrenAttribute);
                if (![items isKindOfClass:NSArray.class]) return 0;
                NSString *want = segments[i];
                id match = nil;
                for (id item in items) {
                    NSArray *attrs = ReadGroup(item, @[@"AXRole", @"AXTitle", @"AXDescription", @"AXEnabled"]);
                    if (!attrs) continue;
                    NSString *title = [attrs[1] isKindOfClass:NSString.class] ? attrs[1] : @"";
                    NSString *desc = [attrs[2] isKindOfClass:NSString.class] ? attrs[2] : @"";
                    BOOL matched = (title.length && [NormalizeMenuLabel(title) isEqualToString:want]) ||
                                   (desc.length && [NormalizeMenuLabel(desc) isEqualToString:want]);
                    if (!matched) continue;
                    if (match) return -2;
                    match = item;
                    if ([attrs[3] isEqual:@NO]) return -6;
                }
                if (!match) return 0;
                if (i + 1 < count) {
                    NSArray *subChildren = AXRead(match, kAXChildrenAttribute);
                    if (![subChildren isKindOfClass:NSArray.class] || subChildren.count != 1) return 0;
                    id submenu = subChildren[0];
                    if (![AXRead(submenu, kAXRoleAttribute) isEqual:@"AXMenu"]) return 0;
                    currentContainer = submenu;
                } else {
                    NSArray *subChildren = AXRead(match, kAXChildrenAttribute);
                    if ([subChildren isKindOfClass:NSArray.class] && subChildren.count > 0) return 0;
                    AXUIElementRef leaf = (__bridge AXUIElementRef)match;
                    CFArrayRef rawActions = NULL;
                    AXError status = AXUIElementCopyActionNames(leaf, &rawActions);
                    NSArray *actions = CFBridgingRelease(rawActions);
                    if (status != kAXErrorSuccess || ![actions containsObject:@"AXPress"]) return 0;
                    if (AXUIElementSetMessagingTimeout(leaf, 1.5f) != kAXErrorSuccess) return 0;
                    if (!allowed(context)) return -4;
                    sent = YES;
                    return AXUIElementPerformAction(leaf, kAXPressAction) == kAXErrorSuccess ? 1 : -1;
                }
            }
            return 0;
        } @catch (NSException *error) {
            return sent ? -1 : 0;
        }
    }
}
