// Native macOS Skydive visual overlay & global emergency-stop guard.
// Renders 60fps CoreAnimation click-through visual feedback (target window aura,
// smooth gliding agent pointer, click ripples, drag trails, hotkey badges,
// spotlight annotations, and emergency stop banners) with NSWindowSharingNone
// so screen capture / cua-driver / Vision OCR never see the overlay.

#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <QuartzCore/QuartzCore.h>
#include <stdbool.h>
#include <stdint.h>

// Visual style palette codes shared with Rust (`SkydiveVisualStyle`).
enum {
    WISE_STYLE_BACKGROUND = 0, // Warm Skydive Orange (#FF6B2B)
    WISE_STYLE_DRIVE      = 1, // Vibrant Coral (#FF4D1A)
    WISE_STYLE_DRY_RUN    = 2, // Electric Violet (#8B5CF6)
    WISE_STYLE_OBSERVING  = 3, // Crisp Cyan (#0EA5E9)
    WISE_STYLE_CONFIRM    = 4, // Alert Amber (#F59E0B)
    WISE_STYLE_DANGER     = 5, // Emergency Crimson (#EF4444)
    WISE_STYLE_SUCCESS    = 6, // Emerald (#10B981)
};

// Action visual kinds shared with Rust (`SkydiveActionKind`).
enum {
    WISE_ACTION_CLICK        = 0,
    WISE_ACTION_DOUBLE_CLICK = 1,
    WISE_ACTION_RIGHT_CLICK  = 2,
    WISE_ACTION_TYPE         = 3,
    WISE_ACTION_SCROLL       = 4,
    WISE_ACTION_DRAG         = 5,
    WISE_ACTION_HOTKEY       = 6,
    WISE_ACTION_INSPECT      = 7,
};

// Annotation shapes shared with Rust (`SkydiveAnnotationShape`).
enum {
    WISE_ANNOT_CIRCLE  = 0,
    WISE_ANNOT_RECT    = 1,
    WISE_ANNOT_ARROW   = 2,
    WISE_ANNOT_CALLOUT = 3,
};

static NSColor *StyleAccentColor(int style) {
    switch (style) {
        case WISE_STYLE_DRIVE:
            return [NSColor colorWithSRGBRed:1.00 green:0.30 blue:0.10 alpha:1.0];
        case WISE_STYLE_DRY_RUN:
            return [NSColor colorWithSRGBRed:0.55 green:0.36 blue:0.96 alpha:1.0];
        case WISE_STYLE_OBSERVING:
            return [NSColor colorWithSRGBRed:0.05 green:0.65 blue:0.91 alpha:1.0];
        case WISE_STYLE_CONFIRM:
            return [NSColor colorWithSRGBRed:0.96 green:0.62 blue:0.04 alpha:1.0];
        case WISE_STYLE_DANGER:
            return [NSColor colorWithSRGBRed:0.94 green:0.27 blue:0.27 alpha:1.0];
        case WISE_STYLE_SUCCESS:
            return [NSColor colorWithSRGBRed:0.06 green:0.73 blue:0.51 alpha:1.0];
        case WISE_STYLE_BACKGROUND:
        default:
            return [NSColor colorWithSRGBRed:1.00 green:0.42 blue:0.17 alpha:1.0];
    }
}

static NSString *SafeNSString(const char *utf8) {
    if (!utf8 || utf8[0] == '\0') return @"";
    NSString *s = [NSString stringWithUTF8String:utf8];
    return s ?: @"";
}

static CGFloat PrimaryDisplayHeight(void) {
    CGRect mainBounds = CGDisplayBounds(CGMainDisplayID());
    return mainBounds.size.height > 0 ? mainBounds.size.height : 1080.0;
}

static NSRect UnionScreensFrame(void) {
    NSArray<NSScreen *> *screens = [NSScreen screens];
    if (screens.count == 0) {
        return NSMakeRect(0, 0, 1440, 900);
    }
    NSRect result = screens.firstObject.frame;
    for (NSScreen *screen in screens) {
        result = NSUnionRect(result, screen.frame);
    }
    return result;
}

static CGPoint CGPointToOverlayPoint(double cgX, double cgY, NSRect overlayFrame) {
    CGFloat mainH = PrimaryDisplayHeight();
    CGFloat cocoaX = (CGFloat)cgX;
    CGFloat cocoaY = mainH - (CGFloat)cgY;
    return CGPointMake(cocoaX - overlayFrame.origin.x, cocoaY - overlayFrame.origin.y);
}

static CGRect CGRectToOverlayRect(double cgX, double cgY, double cgW, double cgH, NSRect overlayFrame) {
    CGFloat mainH = PrimaryDisplayHeight();
    CGFloat cocoaX = (CGFloat)cgX;
    CGFloat cocoaY = mainH - ((CGFloat)cgY + (CGFloat)cgH);
    return CGRectMake(
        cocoaX - overlayFrame.origin.x,
        cocoaY - overlayFrame.origin.y,
        (CGFloat)cgW,
        (CGFloat)cgH
    );
}

static CGPathRef CreateRoundedRectPath(CGRect rect, CGFloat radius) {
    CGFloat clamped = MIN(radius, MIN(rect.size.width, rect.size.height) * 0.5);
    return CGPathCreateWithRoundedRect(rect, MAX(0.0, clamped), MAX(0.0, clamped), NULL);
}

static CGPathRef CreatePointerPath(void) {
    CGMutablePathRef path = CGPathCreateMutable();
    // Crisp Skydive arrow pointer with hotspot at (0, 0) pointing up-left in Cocoa coords
    // (remember Cocoa Y grows upward, so tip at (0, 0), body extends down-right).
    CGPathMoveToPoint(path, NULL, 0.0, 0.0);
    CGPathAddLineToPoint(path, NULL, 0.0, -21.0);
    CGPathAddLineToPoint(path, NULL, 5.4, -15.8);
    CGPathAddLineToPoint(path, NULL, 9.8, -23.5);
    CGPathAddLineToPoint(path, NULL, 12.8, -22.0);
    CGPathAddLineToPoint(path, NULL, 8.5, -14.3);
    CGPathAddLineToPoint(path, NULL, 15.2, -14.3);
    CGPathCloseSubpath(path);
    return path;
}

@interface WiseSkydiveOverlayController : NSObject
@property (nonatomic, strong) NSPanel *window;
@property (nonatomic, strong) NSView *canvasView;
@property (nonatomic, strong) CALayer *rootLayer;
@property (nonatomic, strong) CAShapeLayer *windowAuraLayer;
@property (nonatomic, strong) CALayer *windowBadgeLayer;
@property (nonatomic, strong) CATextLayer *windowBadgeText;
@property (nonatomic, strong) CALayer *cursorContainer;
@property (nonatomic, strong) CAShapeLayer *cursorShape;
@property (nonatomic, strong) CALayer *cursorPillLayer;
@property (nonatomic, strong) CATextLayer *cursorPillText;
@property (nonatomic, strong) CALayer *ephemeralLayer;
@property (nonatomic, strong) CALayer *annotationsLayer;
@property (nonatomic, strong) CAShapeLayer *spotlightDimLayer;
@property (nonatomic, strong) CALayer *keycapLayer;
@property (nonatomic, strong) CALayer *bannerLayer;
@property (nonatomic, assign) BOOL hasCursorPos;
@property (nonatomic, assign) CGPoint lastCursorPos;
@property (nonatomic, assign) uint64_t auraGeneration;
@property (nonatomic, assign) uint64_t cursorGeneration;
@property (nonatomic, assign) uint64_t keycapGeneration;
@property (nonatomic, assign) uint64_t bannerGeneration;
@property (nonatomic, strong) NSMutableDictionary<NSString *, CALayer *> *annotationMap;
@end

@implementation WiseSkydiveOverlayController

+ (instancetype)shared {
    static WiseSkydiveOverlayController *instance = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        instance = [[WiseSkydiveOverlayController alloc] init];
    });
    return instance;
}

- (instancetype)init {
    self = [super init];
    if (self) {
        _annotationMap = [NSMutableDictionary dictionary];
        [[NSNotificationCenter defaultCenter] addObserver:self
                                                 selector:@selector(handleScreenParametersChanged:)
                                                     name:NSApplicationDidChangeScreenParametersNotification
                                                   object:nil];
    }
    return self;
}

- (void)handleScreenParametersChanged:(NSNotification *)note {
    (void)note;
    if (!self.window) return;
    NSRect targetFrame = UnionScreensFrame();
    if (!NSEqualRects(self.window.frame, targetFrame)) {
        [self.window setFrame:targetFrame display:NO];
        self.canvasView.frame = NSMakeRect(0, 0, targetFrame.size.width, targetFrame.size.height);
    }
}

- (void)ensureWindow {
    NSRect targetFrame = UnionScreensFrame();
    if (!self.window) {
        NSPanel *panel = [[NSPanel alloc]
            initWithContentRect:targetFrame
                      styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel
                        backing:NSBackingStoreBuffered
                          defer:NO];
        panel.opaque = NO;
        panel.backgroundColor = [NSColor clearColor];
        panel.hasShadow = NO;
        panel.ignoresMouseEvents = YES;
        panel.hidesOnDeactivate = NO;
        panel.releasedWhenClosed = NO;
        panel.level = NSScreenSaverWindowLevel - 1;
        panel.sharingType = NSWindowSharingNone; // Invisible to ScreenCaptureKit / cua-driver / OCR
        panel.collectionBehavior =
            NSWindowCollectionBehaviorCanJoinAllSpaces |
            NSWindowCollectionBehaviorFullScreenAuxiliary |
            NSWindowCollectionBehaviorStationary |
            NSWindowCollectionBehaviorIgnoresCycle;

        NSView *view = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, targetFrame.size.width, targetFrame.size.height)];
        view.wantsLayer = YES;
        view.layer.backgroundColor = [NSColor clearColor].CGColor;
        panel.contentView = view;

        self.window = panel;
        self.canvasView = view;
        self.rootLayer = view.layer;

        // Layer ordering: spotlight dim -> window aura -> annotations -> ephemeral ripples/trails -> cursor -> banner
        self.spotlightDimLayer = [CAShapeLayer layer];
        self.spotlightDimLayer.fillRule = kCAFillRuleEvenOdd;
        self.spotlightDimLayer.fillColor = [NSColor colorWithSRGBRed:0.03 green:0.04 blue:0.06 alpha:0.24].CGColor;
        self.spotlightDimLayer.opacity = 0.0;
        [self.rootLayer addSublayer:self.spotlightDimLayer];

        self.windowAuraLayer = [CAShapeLayer layer];
        self.windowAuraLayer.fillColor = [NSColor clearColor].CGColor;
        self.windowAuraLayer.lineWidth = 2.5;
        self.windowAuraLayer.shadowOpacity = 0.85;
        self.windowAuraLayer.shadowRadius = 10.0;
        self.windowAuraLayer.shadowOffset = CGSizeZero;
        self.windowAuraLayer.opacity = 0.0;
        [self.rootLayer addSublayer:self.windowAuraLayer];

        self.windowBadgeLayer = [CALayer layer];
        self.windowBadgeLayer.cornerRadius = 11.0;
        self.windowBadgeLayer.borderWidth = 1.0;
        self.windowBadgeLayer.shadowColor = [NSColor blackColor].CGColor;
        self.windowBadgeLayer.shadowOpacity = 0.35;
        self.windowBadgeLayer.shadowRadius = 8.0;
        self.windowBadgeLayer.shadowOffset = CGSizeMake(0, -2);
        self.windowBadgeLayer.opacity = 0.0;

        self.windowBadgeText = [CATextLayer layer];
        self.windowBadgeText.contentsScale = NSScreen.mainScreen.backingScaleFactor ?: 2.0;
        self.windowBadgeText.fontSize = 11.5;
        self.windowBadgeText.font = (__bridge CFTypeRef)[NSFont systemFontOfSize:11.5 weight:NSFontWeightSemibold];
        self.windowBadgeText.foregroundColor = [NSColor whiteColor].CGColor;
        self.windowBadgeText.alignmentMode = kCAAlignmentCenter;
        [self.windowBadgeLayer addSublayer:self.windowBadgeText];
        [self.rootLayer addSublayer:self.windowBadgeLayer];

        self.annotationsLayer = [CALayer layer];
        [self.rootLayer addSublayer:self.annotationsLayer];

        self.ephemeralLayer = [CALayer layer];
        [self.rootLayer addSublayer:self.ephemeralLayer];

        // Gliding Skydive pointer
        self.cursorContainer = [CALayer layer];
        self.cursorContainer.opacity = 0.0;

        self.cursorShape = [CAShapeLayer layer];
        CGPathRef ptrPath = CreatePointerPath();
        self.cursorShape.path = ptrPath;
        CGPathRelease(ptrPath);
        self.cursorShape.strokeColor = [NSColor whiteColor].CGColor;
        self.cursorShape.lineWidth = 1.75;
        self.cursorShape.lineJoin = kCALineJoinRound;
        self.cursorShape.shadowColor = [NSColor blackColor].CGColor;
        self.cursorShape.shadowOpacity = 0.45;
        self.cursorShape.shadowRadius = 6.0;
        self.cursorShape.shadowOffset = CGSizeMake(0, -2);
        [self.cursorContainer addSublayer:self.cursorShape];

        self.cursorPillLayer = [CALayer layer];
        self.cursorPillLayer.cornerRadius = 10.0;
        self.cursorPillLayer.backgroundColor = [NSColor colorWithSRGBRed:0.09 green:0.10 blue:0.13 alpha:0.90].CGColor;
        self.cursorPillLayer.borderWidth = 1.0;
        self.cursorPillLayer.shadowColor = [NSColor blackColor].CGColor;
        self.cursorPillLayer.shadowOpacity = 0.35;
        self.cursorPillLayer.shadowRadius = 8.0;
        self.cursorPillLayer.shadowOffset = CGSizeMake(0, -2);

        self.cursorPillText = [CATextLayer layer];
        self.cursorPillText.contentsScale = NSScreen.mainScreen.backingScaleFactor ?: 2.0;
        self.cursorPillText.fontSize = 11.5;
        self.cursorPillText.font = (__bridge CFTypeRef)[NSFont systemFontOfSize:11.5 weight:NSFontWeightMedium];
        self.cursorPillText.foregroundColor = [NSColor whiteColor].CGColor;
        self.cursorPillText.alignmentMode = kCAAlignmentCenter;
        [self.cursorPillLayer addSublayer:self.cursorPillText];
        [self.cursorContainer addSublayer:self.cursorPillLayer];

        [self.rootLayer addSublayer:self.cursorContainer];
    } else if (!NSEqualRects(self.window.frame, targetFrame)) {
        [self.window setFrame:targetFrame display:NO];
        self.canvasView.frame = NSMakeRect(0, 0, targetFrame.size.width, targetFrame.size.height);
    }

    if (!self.window.isVisible) {
        [self.window orderFrontRegardless];
    }
}

- (CGSize)measureText:(NSString *)text fontSize:(CGFloat)size weight:(NSFontWeight)weight maxWidth:(CGFloat)maxWidth {
    if (text.length == 0) return CGSizeZero;
    NSFont *font = [NSFont systemFontOfSize:size weight:weight];
    CGRect bounds = [text boundingRectWithSize:CGSizeMake(maxWidth, 200.0)
                                       options:NSStringDrawingUsesLineFragmentOrigin | NSStringDrawingUsesFontLeading
                                    attributes:@{ NSFontAttributeName: font }
                                       context:nil];
    return CGSizeMake(ceil(bounds.size.width), ceil(bounds.size.height));
}

- (void)highlightWindow:(CGRect)cgRect style:(int)style badge:(NSString *)badge durationMs:(int)durationMs {
    [self ensureWindow];
    NSColor *accent = StyleAccentColor(style);
    CGRect localRect = CGRectToOverlayRect(cgRect.origin.x, cgRect.origin.y, cgRect.size.width, cgRect.size.height, self.window.frame);
    if (localRect.size.width < 4 || localRect.size.height < 4) return;

    CGRect insetRect = CGRectInset(localRect, 1.5, 1.5);
    CGPathRef path = CreateRoundedRectPath(insetRect, 12.0);
    CGPathRef prevPath = self.windowAuraLayer.path;
    BOOL wasVisible = self.windowAuraLayer.opacity > 0.05 && prevPath != NULL;

    [CATransaction begin];
    [CATransaction setAnimationDuration:0.20];
    if (wasVisible) {
        CABasicAnimation *morph = [CABasicAnimation animationWithKeyPath:@"path"];
        morph.fromValue = (__bridge id)prevPath;
        morph.toValue = (__bridge id)path;
        morph.duration = 0.18;
        morph.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseInEaseOut];
        [self.windowAuraLayer addAnimation:morph forKey:@"wiseAuraMorph"];
    }
    self.windowAuraLayer.path = path;
    self.windowAuraLayer.strokeColor = accent.CGColor;
    self.windowAuraLayer.shadowColor = accent.CGColor;
    self.windowAuraLayer.lineDashPattern = (style == WISE_STYLE_DRY_RUN) ? @[@8, @5] : nil;
    self.windowAuraLayer.opacity = 0.92;
    [CATransaction commit];
    CGPathRelease(path);

    // Subtle breathing glow animation on the window aura
    [self.windowAuraLayer removeAnimationForKey:@"wiseAuraPulse"];
    CABasicAnimation *pulse = [CABasicAnimation animationWithKeyPath:@"shadowRadius"];
    pulse.fromValue = @(7.0);
    pulse.toValue = @(15.0);
    pulse.duration = 1.3;
    pulse.autoreverses = YES;
    pulse.repeatCount = HUGE_VALF;
    pulse.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseInEaseOut];
    [self.windowAuraLayer addAnimation:pulse forKey:@"wiseAuraPulse"];

    if (badge.length > 0) {
        CGSize textSize = [self measureText:badge fontSize:11.5 weight:NSFontWeightSemibold maxWidth:320.0];
        CGFloat padX = 11.0;
        CGFloat badgeW = textSize.width + padX * 2.0;
        CGFloat badgeH = 22.0;
        CGFloat maxX = MAX(12.0, self.window.frame.size.width - badgeW - 12.0);
        CGFloat maxY = MAX(12.0, self.window.frame.size.height - badgeH - 36.0);
        CGFloat badgeX = MIN(MAX(12.0, localRect.origin.x + 12.0), maxX);
        CGFloat badgeY = MIN(MAX(12.0, localRect.origin.y + localRect.size.height - badgeH - 10.0), maxY);

        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        self.windowBadgeLayer.frame = CGRectMake(badgeX, badgeY, badgeW, badgeH);
        self.windowBadgeLayer.backgroundColor = [NSColor colorWithSRGBRed:0.08 green:0.09 blue:0.12 alpha:0.86].CGColor;
        self.windowBadgeLayer.borderColor = [accent colorWithAlphaComponent:0.75].CGColor;
        self.windowBadgeText.string = badge;
        self.windowBadgeText.frame = CGRectMake(padX, (badgeH - textSize.height) * 0.5 - 0.5, textSize.width, textSize.height + 1.0);
        self.windowBadgeLayer.opacity = 1.0;
        [CATransaction commit];
    } else {
        self.windowBadgeLayer.opacity = 0.0;
    }

    uint64_t gen = ++self.auraGeneration;
    if (durationMs > 0) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)durationMs * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
            if (self.auraGeneration != gen) return;
            [self.windowAuraLayer removeAnimationForKey:@"wiseAuraPulse"];
            [CATransaction begin];
            [CATransaction setAnimationDuration:0.35];
            self.windowAuraLayer.opacity = 0.0;
            self.windowBadgeLayer.opacity = 0.0;
            [CATransaction commit];
        });
    }
}

- (void)spawnRippleAt:(CGPoint)pt color:(NSColor *)accent doubleRing:(BOOL)doubleRing {
    int count = doubleRing ? 2 : 1;
    for (int i = 0; i < count; i++) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(i * 120) * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
            CAShapeLayer *ring = [CAShapeLayer layer];
            CGFloat baseRadius = 18.0;
            CGRect r = CGRectMake(-baseRadius, -baseRadius, baseRadius * 2.0, baseRadius * 2.0);
            CGPathRef circle = CGPathCreateWithEllipseInRect(r, NULL);
            ring.path = circle;
            CGPathRelease(circle);
            ring.position = pt;
            ring.fillColor = [accent colorWithAlphaComponent:0.18].CGColor;
            ring.strokeColor = accent.CGColor;
            ring.lineWidth = 2.4;
            ring.opacity = 0.0;
            [self.ephemeralLayer addSublayer:ring];

            CABasicAnimation *scale = [CABasicAnimation animationWithKeyPath:@"transform.scale"];
            scale.fromValue = @(0.28);
            scale.toValue = @(2.15);

            CABasicAnimation *fade = [CABasicAnimation animationWithKeyPath:@"opacity"];
            fade.fromValue = @(0.95);
            fade.toValue = @(0.0);

            CAAnimationGroup *group = [CAAnimationGroup animation];
            group.animations = @[scale, fade];
            group.duration = 0.56;
            group.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseOut];
            group.removedOnCompletion = YES;
            [ring addAnimation:group forKey:@"wiseRipple"];

            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(620 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
                [ring removeFromSuperlayer];
            });
        });
    }
}

- (void)spawnTargetBox:(CGRect)localRect color:(NSColor *)accent durationMs:(int)durationMs {
    if (localRect.size.width < 2 || localRect.size.height < 2) return;
    CAShapeLayer *box = [CAShapeLayer layer];
    CGPathRef p = CreateRoundedRectPath(CGRectInset(localRect, -2.0, -2.0), 6.0);
    box.path = p;
    CGPathRelease(p);
    box.fillColor = [accent colorWithAlphaComponent:0.12].CGColor;
    box.strokeColor = accent.CGColor;
    box.lineWidth = 2.0;
    box.opacity = 0.95;
    [self.ephemeralLayer addSublayer:box];

    int ms = MAX(durationMs, 420);
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)ms * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        [CATransaction begin];
        [CATransaction setAnimationDuration:0.25];
        box.opacity = 0.0;
        [CATransaction commit];
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(280 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
            [box removeFromSuperlayer];
        });
    });
}

- (void)spawnDragTrailFrom:(CGPoint)fromPt to:(CGPoint)toPt color:(NSColor *)accent {
    CAShapeLayer *line = [CAShapeLayer layer];
    CGMutablePathRef path = CGPathCreateMutable();
    CGPathMoveToPoint(path, NULL, fromPt.x, fromPt.y);
    CGPathAddLineToPoint(path, NULL, toPt.x, toPt.y);
    line.path = path;
    CGPathRelease(path);
    line.strokeColor = accent.CGColor;
    line.fillColor = [NSColor clearColor].CGColor;
    line.lineWidth = 3.0;
    line.lineCap = kCALineCapRound;
    line.lineDashPattern = @[@6, @4];
    line.shadowColor = accent.CGColor;
    line.shadowOpacity = 0.7;
    line.shadowRadius = 6.0;
    line.shadowOffset = CGSizeZero;
    [self.ephemeralLayer addSublayer:line];

    CABasicAnimation *draw = [CABasicAnimation animationWithKeyPath:@"strokeEnd"];
    draw.fromValue = @(0.0);
    draw.toValue = @(1.0);
    draw.duration = 0.28;
    draw.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseInEaseOut];
    [line addAnimation:draw forKey:@"wiseDragDraw"];

    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(950 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
        [CATransaction begin];
        [CATransaction setAnimationDuration:0.3];
        line.opacity = 0.0;
        [CATransaction commit];
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(320 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
            [line removeFromSuperlayer];
        });
    });
}

- (void)showActionAtX:(double)x
                    y:(double)y
                fromX:(double)fromX
                fromY:(double)fromY
                 boxX:(double)boxX
                 boxY:(double)boxY
                 boxW:(double)boxW
                 boxH:(double)boxH
                 kind:(int)kind
                style:(int)style
                label:(NSString *)label
           durationMs:(int)durationMs {
    [self ensureWindow];
    NSColor *accent = StyleAccentColor(style);
    CGPoint targetPt = CGPointToOverlayPoint(x, y, self.window.frame);

    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    self.cursorShape.fillColor = accent.CGColor;
    if (label.length > 0) {
        CGSize textSize = [self measureText:label fontSize:11.5 weight:NSFontWeightMedium maxWidth:260.0];
        CGFloat padX = 10.0;
        CGFloat pillW = textSize.width + padX * 2.0;
        CGFloat pillH = 22.0;
        self.cursorPillLayer.hidden = NO;
        self.cursorPillLayer.frame = CGRectMake(16.0, -34.0, pillW, pillH);
        self.cursorPillLayer.borderColor = [accent colorWithAlphaComponent:0.70].CGColor;
        self.cursorPillText.string = label;
        self.cursorPillText.frame = CGRectMake(padX, (pillH - textSize.height) * 0.5 - 0.5, textSize.width, textSize.height + 1.0);
    } else {
        self.cursorPillLayer.hidden = YES;
    }
    if (!self.hasCursorPos) {
        self.cursorContainer.position = targetPt;
        self.hasCursorPos = YES;
        self.lastCursorPos = targetPt;
    }
    [CATransaction commit];

    // Smooth quadratic Bezier curved glide from previous cursor position to new target
    CGPoint startPt = self.lastCursorPos;
    CGFloat dist = hypot(targetPt.x - startPt.x, targetPt.y - startPt.y);
    double glideSec = dist < 4.0 ? 0.05 : MIN(0.34, MAX(0.15, dist / 2200.0));

    if (dist >= 24.0) {
        CGMutablePathRef arcPath = CGPathCreateMutable();
        CGPathMoveToPoint(arcPath, NULL, startPt.x, startPt.y);
        CGFloat midX = (startPt.x + targetPt.x) * 0.5;
        CGFloat midY = (startPt.y + targetPt.y) * 0.5;
        CGFloat lift = MIN(42.0, dist * 0.14);
        CGPathAddQuadCurveToPoint(arcPath, NULL, midX, midY + lift, targetPt.x, targetPt.y);

        CAKeyframeAnimation *glide = [CAKeyframeAnimation animationWithKeyPath:@"position"];
        glide.path = arcPath;
        glide.duration = glideSec;
        glide.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseInEaseOut];
        [self.cursorContainer addAnimation:glide forKey:@"wiseCursorGlide"];
        CGPathRelease(arcPath);
    }

    [CATransaction begin];
    [CATransaction setDisableActions:(dist >= 24.0)];
    self.cursorContainer.position = targetPt;
    [CATransaction commit];

    [CATransaction begin];
    [CATransaction setAnimationDuration:0.14];
    self.cursorContainer.opacity = 1.0;
    [CATransaction commit];
    self.lastCursorPos = targetPt;

    // Crisp click press-down micro-bounce on pointer tip
    if (kind == WISE_ACTION_CLICK || kind == WISE_ACTION_DOUBLE_CLICK || kind == WISE_ACTION_RIGHT_CLICK) {
        CAKeyframeAnimation *press = [CAKeyframeAnimation animationWithKeyPath:@"transform.scale"];
        press.values = @[@1.0, @0.82, @1.04, @1.0];
        press.keyTimes = @[@0.0, @0.35, @0.75, @1.0];
        press.duration = 0.22;
        press.beginTime = CACurrentMediaTime() + (dist >= 24.0 ? glideSec * 0.72 : 0.0);
        [self.cursorShape addAnimation:press forKey:@"wiseCursorPress"];
    }

    if (boxW > 2.0 && boxH > 2.0) {
        CGRect localBox = CGRectToOverlayRect(boxX, boxY, boxW, boxH, self.window.frame);
        [self spawnTargetBox:localBox color:accent durationMs:MAX(durationMs, 550)];
    }

    if (kind == WISE_ACTION_CLICK || kind == WISE_ACTION_RIGHT_CLICK) {
        [self spawnRippleAt:targetPt color:accent doubleRing:NO];
    } else if (kind == WISE_ACTION_DOUBLE_CLICK) {
        [self spawnRippleAt:targetPt color:accent doubleRing:YES];
    } else if (kind == WISE_ACTION_DRAG && (fromX != 0.0 || fromY != 0.0)) {
        CGPoint fromPt = CGPointToOverlayPoint(fromX, fromY, self.window.frame);
        [self spawnDragTrailFrom:fromPt to:targetPt color:accent];
        [self spawnRippleAt:targetPt color:accent doubleRing:NO];
    } else if (kind == WISE_ACTION_HOTKEY || kind == WISE_ACTION_TYPE) {
        [self spawnRippleAt:targetPt color:accent doubleRing:NO];
    }

    uint64_t gen = ++self.cursorGeneration;
    int fadeDelay = durationMs > 0 ? durationMs : 2200;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)fadeDelay * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        if (self.cursorGeneration != gen) return;
        [CATransaction begin];
        [CATransaction setAnimationDuration:0.35];
        self.cursorContainer.opacity = 0.0;
        [CATransaction commit];
    });
}

- (void)addAnnotationWithId:(NSString *)annotId
                      shape:(int)shape
                          x:(double)x
                          y:(double)y
                          w:(double)w
                          h:(double)h
                        toX:(double)toX
                        toY:(double)toY
                      style:(int)style
                      title:(NSString *)title
                       body:(NSString *)body
                      ttlMs:(int)ttlMs
                  spotlight:(BOOL)spotlight {
    [self ensureWindow];
    NSColor *accent = StyleAccentColor(style);
    NSString *key = annotId.length > 0 ? annotId : [[NSUUID UUID] UUIDString];

    CALayer *existing = self.annotationMap[key];
    if (existing) {
        [existing removeFromSuperlayer];
        [self.annotationMap removeObjectForKey:key];
    }

    CALayer *container = [CALayer layer];
    CGRect localRect = CGRectToOverlayRect(x, y, MAX(w, 24.0), MAX(h, 24.0), self.window.frame);

    if (spotlight) {
        CGMutablePathRef maskPath = CGPathCreateMutable();
        CGPathAddRect(maskPath, NULL, self.rootLayer.bounds);
        CGRect cutout = CGRectInset(localRect, -8.0, -8.0);
        if (shape == WISE_ANNOT_CIRCLE) {
            CGPathAddEllipseInRect(maskPath, NULL, cutout);
        } else {
            CGPathRef rr = CreateRoundedRectPath(cutout, 14.0);
            CGPathAddPath(maskPath, NULL, rr);
            CGPathRelease(rr);
        }
        [CATransaction begin];
        [CATransaction setAnimationDuration:0.24];
        self.spotlightDimLayer.path = maskPath;
        self.spotlightDimLayer.opacity = 1.0;
        [CATransaction commit];
        CGPathRelease(maskPath);
    }

    if (shape == WISE_ANNOT_CIRCLE || shape == WISE_ANNOT_RECT) {
        CAShapeLayer *shapeLayer = [CAShapeLayer layer];
        CGPathRef path = (shape == WISE_ANNOT_CIRCLE)
            ? CGPathCreateWithEllipseInRect(localRect, NULL)
            : CreateRoundedRectPath(localRect, 10.0);
        shapeLayer.path = path;
        CGPathRelease(path);
        shapeLayer.fillColor = [accent colorWithAlphaComponent:0.10].CGColor;
        shapeLayer.strokeColor = accent.CGColor;
        shapeLayer.lineWidth = 3.0;
        shapeLayer.lineCap = kCALineCapRound;
        shapeLayer.shadowColor = accent.CGColor;
        shapeLayer.shadowOpacity = 0.75;
        shapeLayer.shadowRadius = 8.0;
        shapeLayer.shadowOffset = CGSizeZero;
        [container addSublayer:shapeLayer];

        CABasicAnimation *draw = [CABasicAnimation animationWithKeyPath:@"strokeEnd"];
        draw.fromValue = @(0.0);
        draw.toValue = @(1.0);
        draw.duration = 0.42;
        draw.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseOut];
        [shapeLayer addAnimation:draw forKey:@"wiseAnnotDraw"];
    } else if (shape == WISE_ANNOT_ARROW) {
        CGPoint p0 = CGPointToOverlayPoint(x, y, self.window.frame);
        CGPoint p1 = CGPointToOverlayPoint(toX, toY, self.window.frame);
        CAShapeLayer *arrow = [CAShapeLayer layer];
        CGMutablePathRef path = CGPathCreateMutable();
        CGPathMoveToPoint(path, NULL, p0.x, p0.y);
        CGPathAddLineToPoint(path, NULL, p1.x, p1.y);
        // Arrowhead
        CGFloat angle = atan2(p1.y - p0.y, p1.x - p0.x);
        CGFloat headLen = 13.0;
        CGFloat spread = 0.46;
        CGPathMoveToPoint(path, NULL, p1.x, p1.y);
        CGPathAddLineToPoint(path, NULL, p1.x - headLen * cos(angle - spread), p1.y - headLen * sin(angle - spread));
        CGPathMoveToPoint(path, NULL, p1.x, p1.y);
        CGPathAddLineToPoint(path, NULL, p1.x - headLen * cos(angle + spread), p1.y - headLen * sin(angle + spread));
        arrow.path = path;
        CGPathRelease(path);
        arrow.strokeColor = accent.CGColor;
        arrow.fillColor = [NSColor clearColor].CGColor;
        arrow.lineWidth = 3.2;
        arrow.lineCap = kCALineCapRound;
        arrow.lineJoin = kCALineJoinRound;
        arrow.shadowColor = accent.CGColor;
        arrow.shadowOpacity = 0.75;
        arrow.shadowRadius = 6.0;
        arrow.shadowOffset = CGSizeZero;
        [container addSublayer:arrow];

        CABasicAnimation *draw = [CABasicAnimation animationWithKeyPath:@"strokeEnd"];
        draw.fromValue = @(0.0);
        draw.toValue = @(1.0);
        draw.duration = 0.32;
        [arrow addAnimation:draw forKey:@"wiseArrowDraw"];
    }

    // Callout card (for WISE_ANNOT_CALLOUT or whenever title/body is provided on any shape)
    if (title.length > 0 || body.length > 0) {
        CGFloat maxTextW = 260.0;
        CGSize titleSize = [self measureText:title fontSize:12.5 weight:NSFontWeightSemibold maxWidth:maxTextW];
        CGSize bodySize = [self measureText:body fontSize:11.5 weight:NSFontWeightRegular maxWidth:maxTextW];
        CGFloat padX = 12.0;
        CGFloat padY = 9.0;
        CGFloat gap = (title.length > 0 && body.length > 0) ? 4.0 : 0.0;
        CGFloat cardW = MAX(titleSize.width, bodySize.width) + padX * 2.0;
        CGFloat cardH = titleSize.height + bodySize.height + gap + padY * 2.0;
        CGFloat rawCardX = (shape == WISE_ANNOT_CALLOUT)
            ? localRect.origin.x
            : localRect.origin.x + localRect.size.width * 0.5 - cardW * 0.5;
        CGFloat rawCardY = (shape == WISE_ANNOT_CALLOUT)
            ? localRect.origin.y
            : localRect.origin.y + localRect.size.height + 10.0;
        CGFloat cardX = MIN(MAX(14.0, rawCardX), MAX(14.0, self.window.frame.size.width - cardW - 14.0));
        CGFloat cardY = MIN(MAX(14.0, rawCardY), MAX(14.0, self.window.frame.size.height - cardH - 42.0));

        CALayer *card = [CALayer layer];
        card.frame = CGRectMake(cardX, cardY, cardW, cardH);
        card.cornerRadius = 11.0;
        card.backgroundColor = [NSColor colorWithSRGBRed:0.08 green:0.09 blue:0.12 alpha:0.90].CGColor;
        card.borderWidth = 1.2;
        card.borderColor = [accent colorWithAlphaComponent:0.85].CGColor;
        card.shadowColor = [NSColor blackColor].CGColor;
        card.shadowOpacity = 0.40;
        card.shadowRadius = 12.0;
        card.shadowOffset = CGSizeMake(0, -3);

        CGFloat cursorY = cardH - padY;
        if (title.length > 0) {
            CATextLayer *tl = [CATextLayer layer];
            tl.contentsScale = NSScreen.mainScreen.backingScaleFactor ?: 2.0;
            tl.fontSize = 12.5;
            tl.font = (__bridge CFTypeRef)[NSFont systemFontOfSize:12.5 weight:NSFontWeightSemibold];
            tl.foregroundColor = [NSColor whiteColor].CGColor;
            tl.wrapped = YES;
            tl.string = title;
            cursorY -= titleSize.height;
            tl.frame = CGRectMake(padX, cursorY, maxTextW, titleSize.height + 2.0);
            [card addSublayer:tl];
            cursorY -= gap;
        }
        if (body.length > 0) {
            CATextLayer *bl = [CATextLayer layer];
            bl.contentsScale = NSScreen.mainScreen.backingScaleFactor ?: 2.0;
            bl.fontSize = 11.5;
            bl.font = (__bridge CFTypeRef)[NSFont systemFontOfSize:11.5 weight:NSFontWeightRegular];
            bl.foregroundColor = [NSColor colorWithSRGBRed:0.84 green:0.87 blue:0.92 alpha:1.0].CGColor;
            bl.wrapped = YES;
            bl.string = body;
            cursorY -= bodySize.height;
            bl.frame = CGRectMake(padX, cursorY, maxTextW, bodySize.height + 2.0);
            [card addSublayer:bl];
        }
        [container addSublayer:card];
    }

    [self.annotationsLayer addSublayer:container];
    self.annotationMap[key] = container;

    if (ttlMs > 0) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)ttlMs * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
            if (self.annotationMap[key] != container) return;
            [CATransaction begin];
            [CATransaction setAnimationDuration:0.3];
            container.opacity = 0.0;
            [CATransaction commit];
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(320 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
                if (self.annotationMap[key] == container) {
                    [container removeFromSuperlayer];
                    [self.annotationMap removeObjectForKey:key];
                    if (self.annotationMap.count == 0) {
                        [CATransaction begin];
                        [CATransaction setAnimationDuration:0.25];
                        self.spotlightDimLayer.opacity = 0.0;
                        [CATransaction commit];
                    }
                }
            });
        });
    }
}

- (void)showKeycap:(NSString *)keysText atX:(double)x y:(double)y style:(int)style durationMs:(int)durationMs {
    if (keysText.length == 0) return;
    [self ensureWindow];
    if (self.keycapLayer) {
        [self.keycapLayer removeFromSuperlayer];
        self.keycapLayer = nil;
    }
    NSColor *accent = StyleAccentColor(style);
    CGSize textSize = [self measureText:keysText fontSize:14.0 weight:NSFontWeightSemibold maxWidth:360.0];
    CGFloat padX = 16.0;
    CGFloat padY = 8.0;
    CGFloat w = textSize.width + padX * 2.0;
    CGFloat h = textSize.height + padY * 2.0;

    CGPoint anchor = (x > 1.0 || y > 1.0)
        ? CGPointToOverlayPoint(x, y, self.window.frame)
        : CGPointMake(self.window.frame.size.width * 0.5, 118.0);
    CGFloat kx = MIN(MAX(16.0, anchor.x - w * 0.5), MAX(16.0, self.window.frame.size.width - w - 16.0));
    CGFloat ky = MIN(MAX(78.0, anchor.y - h - 22.0), MAX(78.0, self.window.frame.size.height - h - 42.0));

    CALayer *pill = [CALayer layer];
    pill.frame = CGRectMake(kx, ky, w, h);
    pill.cornerRadius = 11.0;
    pill.backgroundColor = [NSColor colorWithSRGBRed:0.08 green:0.09 blue:0.12 alpha:0.92].CGColor;
    pill.borderWidth = 1.4;
    pill.borderColor = [accent colorWithAlphaComponent:0.82].CGColor;
    pill.shadowColor = [NSColor blackColor].CGColor;
    pill.shadowOpacity = 0.42;
    pill.shadowRadius = 12.0;
    pill.shadowOffset = CGSizeMake(0, -3);

    CATextLayer *tl = [CATextLayer layer];
    tl.contentsScale = NSScreen.mainScreen.backingScaleFactor ?: 2.0;
    tl.fontSize = 14.0;
    tl.font = (__bridge CFTypeRef)[NSFont monospacedSystemFontOfSize:14.0 weight:NSFontWeightSemibold];
    tl.foregroundColor = [NSColor whiteColor].CGColor;
    tl.alignmentMode = kCAAlignmentCenter;
    tl.string = keysText;
    tl.frame = CGRectMake(padX, (h - textSize.height) * 0.5 - 0.5, textSize.width, textSize.height + 1.0);
    [pill addSublayer:tl];

    [self.rootLayer addSublayer:pill];
    self.keycapLayer = pill;

    uint64_t gen = ++self.keycapGeneration;
    int ms = durationMs > 0 ? durationMs : 1150;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)ms * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        if (self.keycapGeneration != gen) return;
        [CATransaction begin];
        [CATransaction setAnimationDuration:0.25];
        pill.opacity = 0.0;
        [CATransaction commit];
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(280 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
            if (self.keycapLayer == pill) {
                [pill removeFromSuperlayer];
                self.keycapLayer = nil;
            }
        });
    });
}

- (void)clearAnnotations {
    for (CALayer *layer in self.annotationMap.allValues) {
        [layer removeFromSuperlayer];
    }
    [self.annotationMap removeAllObjects];
    [CATransaction begin];
    [CATransaction setAnimationDuration:0.2];
    self.spotlightDimLayer.opacity = 0.0;
    [CATransaction commit];
}

- (void)showBannerTitle:(NSString *)title subtitle:(NSString *)subtitle style:(int)style durationMs:(int)durationMs {
    [self ensureWindow];
    if (self.keycapLayer) {
        [self.keycapLayer removeFromSuperlayer];
        self.keycapLayer = nil;
    }
    if (self.bannerLayer) {
        [self.bannerLayer removeFromSuperlayer];
        self.bannerLayer = nil;
    }
    NSColor *accent = StyleAccentColor(style);
    CGSize tSize = [self measureText:title fontSize:13.0 weight:NSFontWeightSemibold maxWidth:420.0];
    CGSize sSize = [self measureText:subtitle fontSize:11.5 weight:NSFontWeightRegular maxWidth:420.0];
    CGFloat padX = 18.0;
    CGFloat padY = 10.0;
    CGFloat gap = (subtitle.length > 0) ? 3.0 : 0.0;
    CGFloat w = MAX(tSize.width, sSize.width) + padX * 2.0 + 16.0;
    CGFloat h = tSize.height + sSize.height + gap + padY * 2.0;

    NSScreen *mainScreen = NSScreen.mainScreen ?: NSScreen.screens.firstObject;
    NSRect screenFrame = mainScreen ? mainScreen.visibleFrame : self.window.frame;
    CGFloat localCenterX = NSMidX(screenFrame) - self.window.frame.origin.x;
    CGFloat localTopY = NSMaxY(screenFrame) - self.window.frame.origin.y - h - 22.0;

    CALayer *banner = [CALayer layer];
    banner.frame = CGRectMake(localCenterX - w * 0.5, localTopY, w, h);
    banner.cornerRadius = 14.0;
    banner.backgroundColor = [NSColor colorWithSRGBRed:0.08 green:0.09 blue:0.12 alpha:0.92].CGColor;
    banner.borderWidth = 1.5;
    banner.borderColor = [accent colorWithAlphaComponent:0.9].CGColor;
    banner.shadowColor = [NSColor blackColor].CGColor;
    banner.shadowOpacity = 0.45;
    banner.shadowRadius = 16.0;
    banner.shadowOffset = CGSizeMake(0, -4);

    // Glowing indicator dot
    CALayer *dot = [CALayer layer];
    dot.frame = CGRectMake(14.0, (h - 9.0) * 0.5, 9.0, 9.0);
    dot.cornerRadius = 4.5;
    dot.backgroundColor = accent.CGColor;
    dot.shadowColor = accent.CGColor;
    dot.shadowOpacity = 0.9;
    dot.shadowRadius = 5.0;
    dot.shadowOffset = CGSizeZero;
    [banner addSublayer:dot];

    CGFloat textX = 32.0;
    CGFloat curY = h - padY - tSize.height;
    CATextLayer *tl = [CATextLayer layer];
    tl.contentsScale = NSScreen.mainScreen.backingScaleFactor ?: 2.0;
    tl.fontSize = 13.0;
    tl.font = (__bridge CFTypeRef)[NSFont systemFontOfSize:13.0 weight:NSFontWeightSemibold];
    tl.foregroundColor = [NSColor whiteColor].CGColor;
    tl.string = title;
    tl.frame = CGRectMake(textX, curY, w - textX - 14.0, tSize.height + 2.0);
    [banner addSublayer:tl];

    if (subtitle.length > 0) {
        CATextLayer *sl = [CATextLayer layer];
        sl.contentsScale = NSScreen.mainScreen.backingScaleFactor ?: 2.0;
        sl.fontSize = 11.5;
        sl.font = (__bridge CFTypeRef)[NSFont systemFontOfSize:11.5 weight:NSFontWeightRegular];
        sl.foregroundColor = [NSColor colorWithSRGBRed:0.80 green:0.84 blue:0.90 alpha:1.0].CGColor;
        sl.string = subtitle;
        sl.frame = CGRectMake(textX, curY - gap - sSize.height, w - textX - 14.0, sSize.height + 2.0);
        [banner addSublayer:sl];
    }

    [self.rootLayer addSublayer:banner];
    self.bannerLayer = banner;

    uint64_t gen = ++self.bannerGeneration;
    int ms = durationMs > 0 ? durationMs : 2200;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)ms * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        if (self.bannerGeneration != gen) return;
        [CATransaction begin];
        [CATransaction setAnimationDuration:0.3];
        banner.opacity = 0.0;
        [CATransaction commit];
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(320 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
            if (self.bannerLayer == banner) {
                [banner removeFromSuperlayer];
                self.bannerLayer = nil;
            }
        });
    });
}

- (void)hideAll {
    self.auraGeneration++;
    self.cursorGeneration++;
    self.keycapGeneration++;
    self.bannerGeneration++;
    [self.windowAuraLayer removeAnimationForKey:@"wiseAuraPulse"];
    self.windowAuraLayer.opacity = 0.0;
    self.windowBadgeLayer.opacity = 0.0;
    self.cursorContainer.opacity = 0.0;
    [self clearAnnotations];
    if (self.keycapLayer) {
        [self.keycapLayer removeFromSuperlayer];
        self.keycapLayer = nil;
    }
    if (self.bannerLayer) {
        [self.bannerLayer removeFromSuperlayer];
        self.bannerLayer = nil;
    }
    if (self.window) {
        [self.window orderOut:nil];
    }
}

@end

// --- Global Double-Esc & Physical User Input Override Guard ---

typedef void (*WiseVoidCallback)(void);

static id gGlobalKeyMonitor = nil;
static id gLocalKeyMonitor = nil;
static id gGlobalMouseMonitor = nil;
static WiseVoidCallback gOnEsc = NULL;
static WiseVoidCallback gOnUserInput = NULL;
static BOOL gUserOverrideArmed = NO;
static CFAbsoluteTime gOverrideArmedAt = 0.0;
static NSPoint gLastMousePt = {0, 0};
static BOOL gHasLastMousePt = NO;

static BOOL IsWithinOverrideGraceWindow(void) {
    return (CFAbsoluteTimeGetCurrent() - gOverrideArmedAt) < 0.18;
}

static BOOL IsSyntheticEvent(NSEvent *event) {
    CGEventRef cg = event.CGEvent;
    if (!cg) return NO;
    // Synthetic events injected by background automation drivers carry a non-zero source PID.
    int64_t sourcePid = CGEventGetIntegerValueField(cg, kCGEventSourceUnixProcessID);
    return sourcePid != 0;
}

static void HandleKeyEvent(NSEvent *event) {
    if (!event) return;
    if (event.keyCode == 53) { // Escape key
        if (gOnEsc) gOnEsc();
        return;
    }
    if (gUserOverrideArmed && !IsWithinOverrideGraceWindow() && !IsSyntheticEvent(event)) {
        if (gOnUserInput) gOnUserInput();
    }
}

static void HandleMouseEvent(NSEvent *event) {
    if (!gUserOverrideArmed || !event) return;
    if (IsWithinOverrideGraceWindow() || IsSyntheticEvent(event)) return;
    if (event.type == NSEventTypeLeftMouseDown || event.type == NSEventTypeRightMouseDown) {
        if (gOnUserInput) gOnUserInput();
        return;
    }
    NSPoint loc = [NSEvent mouseLocation];
    if (!gHasLastMousePt) {
        gLastMousePt = loc;
        gHasLastMousePt = YES;
        return;
    }
    CGFloat dist = hypot(loc.x - gLastMousePt.x, loc.y - gLastMousePt.y);
    if (dist >= 42.0) {
        gLastMousePt = loc;
        if (gOnUserInput) gOnUserInput();
    }
}

// --- C FFI Exports ---

void wise_skydive_overlay_highlight_window(
    double x, double y, double w, double h,
    int style, const char *badge_utf8, int duration_ms
) {
    NSString *badge = SafeNSString(badge_utf8);
    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            [[WiseSkydiveOverlayController shared] highlightWindow:CGRectMake(x, y, w, h)
                                                             style:style
                                                             badge:badge
                                                        durationMs:duration_ms];
        }
    });
}

void wise_skydive_overlay_show_action(
    double x, double y,
    double from_x, double from_y,
    double box_x, double box_y, double box_w, double box_h,
    int kind, int style,
    const char *label_utf8,
    int duration_ms
) {
    NSString *label = SafeNSString(label_utf8);
    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            [[WiseSkydiveOverlayController shared] showActionAtX:x
                                                               y:y
                                                           fromX:from_x
                                                           fromY:from_y
                                                            boxX:box_x
                                                            boxY:box_y
                                                            boxW:box_w
                                                            boxH:box_h
                                                            kind:kind
                                                           style:style
                                                           label:label
                                                      durationMs:duration_ms];
        }
    });
}

void wise_skydive_overlay_annotate(
    const char *id_utf8,
    int shape,
    double x, double y, double w, double h,
    double to_x, double to_y,
    int style,
    const char *title_utf8,
    const char *body_utf8,
    int ttl_ms,
    bool spotlight
) {
    NSString *annotId = SafeNSString(id_utf8);
    NSString *title = SafeNSString(title_utf8);
    NSString *body = SafeNSString(body_utf8);
    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            [[WiseSkydiveOverlayController shared] addAnnotationWithId:annotId
                                                                 shape:shape
                                                                     x:x
                                                                     y:y
                                                                     w:w
                                                                     h:h
                                                                   toX:to_x
                                                                   toY:to_y
                                                                 style:style
                                                                 title:title
                                                                  body:body
                                                                 ttlMs:ttl_ms
                                                             spotlight:spotlight ? YES : NO];
        }
    });
}

void wise_skydive_overlay_keycap(
    const char *keys_utf8,
    double x, double y,
    int style,
    int duration_ms
) {
    NSString *keys = SafeNSString(keys_utf8);
    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            [[WiseSkydiveOverlayController shared] showKeycap:keys
                                                          atX:x
                                                            y:y
                                                        style:style
                                                   durationMs:duration_ms];
        }
    });
}

void wise_skydive_overlay_clear_annotations(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            [[WiseSkydiveOverlayController shared] clearAnnotations];
        }
    });
}

void wise_skydive_overlay_banner(
    const char *title_utf8,
    const char *subtitle_utf8,
    int style,
    int duration_ms
) {
    NSString *title = SafeNSString(title_utf8);
    NSString *subtitle = SafeNSString(subtitle_utf8);
    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            [[WiseSkydiveOverlayController shared] showBannerTitle:title
                                                          subtitle:subtitle
                                                             style:style
                                                        durationMs:duration_ms];
        }
    });
}

void wise_skydive_overlay_hide(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            [[WiseSkydiveOverlayController shared] hideAll];
        }
    });
}

void wise_skydive_guard_start(WiseVoidCallback on_esc, WiseVoidCallback on_user_input) {
    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            gOnEsc = on_esc;
            gOnUserInput = on_user_input;
            if (!gGlobalKeyMonitor) {
                gGlobalKeyMonitor = [NSEvent addGlobalMonitorForEventsMatchingMask:NSEventMaskKeyDown
                                                                           handler:^(NSEvent *event) {
                    HandleKeyEvent(event);
                }];
            }
            if (!gLocalKeyMonitor) {
                gLocalKeyMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskKeyDown
                                                                         handler:^NSEvent *(NSEvent *event) {
                    HandleKeyEvent(event);
                    return event;
                }];
            }
            if (!gGlobalMouseMonitor) {
                NSEventMask mask = NSEventMaskMouseMoved | NSEventMaskLeftMouseDown | NSEventMaskRightMouseDown;
                gGlobalMouseMonitor = [NSEvent addGlobalMonitorForEventsMatchingMask:mask
                                                                             handler:^(NSEvent *event) {
                    HandleMouseEvent(event);
                }];
            }
        }
    });
}

void wise_skydive_guard_set_user_override_armed(bool armed) {
    dispatch_async(dispatch_get_main_queue(), ^{
        gUserOverrideArmed = armed ? YES : NO;
        if (armed) {
            gOverrideArmedAt = CFAbsoluteTimeGetCurrent();
            gLastMousePt = [NSEvent mouseLocation];
            gHasLastMousePt = YES;
        } else {
            gHasLastMousePt = NO;
        }
    });
}

void wise_skydive_guard_stop(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        gUserOverrideArmed = NO;
        gOnEsc = NULL;
        gOnUserInput = NULL;
        if (gGlobalKeyMonitor) {
            [NSEvent removeMonitor:gGlobalKeyMonitor];
            gGlobalKeyMonitor = nil;
        }
        if (gLocalKeyMonitor) {
            [NSEvent removeMonitor:gLocalKeyMonitor];
            gLocalKeyMonitor = nil;
        }
        if (gGlobalMouseMonitor) {
            [NSEvent removeMonitor:gGlobalMouseMonitor];
            gGlobalMouseMonitor = nil;
        }
    });
}
