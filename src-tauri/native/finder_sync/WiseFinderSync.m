#import <Cocoa/Cocoa.h>
#import <FinderSync/FinderSync.h>

static NSString *const kWiseAppBundleIdentifier = @"com.wise.desktop";
static NSString *const kWiseDeepLinkScheme = @"wise";

@interface WiseFinderSync : FIFinderSync
@end

@implementation WiseFinderSync

- (instancetype)init {
    self = [super init];
    if (self) {
        // 监控根目录，让菜单项出现在所有 Finder 文件夹的右键菜单中。
        NSURL *rootURL = [NSURL fileURLWithPath:@"/" isDirectory:YES];
        FIFinderSyncController.defaultController.directoryURLs = [NSSet setWithObject:rootURL];
    }
    return self;
}

/// 与当前扩展同属一个应用包的宿主应用；开发版/多副本安装时也能指向正确的 Wise。
- (NSURL *)hostApplicationURL {
    NSURL *bundleURL = NSBundle.mainBundle.bundleURL;
    NSURL *appURL = bundleURL;
    for (int i = 0; i < 3 && appURL; i++) {
        appURL = appURL.URLByDeletingLastPathComponent;
    }
    if (appURL && [appURL.pathExtension isEqualToString:@"app"] &&
        [NSFileManager.defaultManager fileExistsAtPath:appURL.path]) {
        return appURL;
    }
    return [[NSWorkspace sharedWorkspace] URLForApplicationWithBundleIdentifier:kWiseAppBundleIdentifier];
}

- (NSArray<NSURL *> *)selectedFolderURLs {
    NSArray<NSURL *> *selectedURLs = FIFinderSyncController.defaultController.selectedItemURLs;
    if (selectedURLs.count == 0) {
        NSURL *targetedURL = FIFinderSyncController.defaultController.targetedURL;
        if (targetedURL) {
            selectedURLs = @[targetedURL];
        }
    }
    NSMutableArray<NSURL *> *folders = [NSMutableArray array];
    for (NSURL *url in selectedURLs) {
        NSNumber *isDirectory = nil;
        if ([url getResourceValue:&isDirectory forKey:NSURLIsDirectoryKey error:nil] && isDirectory.boolValue) {
            [folders addObject:url];
        }
    }
    return folders;
}

- (NSMenu *)menuForMenuKind:(FIMenuKind)menuKind {
    if (menuKind != FIMenuKindContextualMenuForItems && menuKind != FIMenuKindContextualMenuForContainer) {
        return nil;
    }
    NSURL *hostAppURL = [self hostApplicationURL];
    if (!hostAppURL || [self selectedFolderURLs].count == 0) {
        return nil;
    }
    NSMenu *menu = [[NSMenu alloc] initWithTitle:@""];
    NSMenuItem *item = [[NSMenuItem alloc] initWithTitle:@"添加到 Wise"
                                                  action:@selector(addToWise:)
                                           keyEquivalent:@""];
    item.target = self;
    NSImage *icon = [[NSWorkspace sharedWorkspace] iconForFile:hostAppURL.path];
    if (icon) {
        icon.size = NSMakeSize(16, 16);
        item.image = icon;
    }
    [menu addItem:item];
    return menu;
}

- (void)addToWise:(id)sender {
    (void)sender;
    NSURL *hostAppURL = [self hostApplicationURL];
    NSArray<NSURL *> *folders = [self selectedFolderURLs];
    if (!hostAppURL || folders.count == 0) {
        return;
    }

    NSURLComponents *components = [[NSURLComponents alloc] init];
    components.scheme = kWiseDeepLinkScheme;
    components.host = @"finder";
    components.path = @"/add-folders";
    NSMutableArray<NSURLQueryItem *> *queryItems = [NSMutableArray array];
    for (NSURL *folder in folders) {
        [queryItems addObject:[NSURLQueryItem queryItemWithName:@"path" value:folder.path]];
    }
    components.queryItems = queryItems;

    NSURL *deepLink = components.URL;
    if (!deepLink) {
        return;
    }

    NSWorkspaceOpenConfiguration *configuration = [NSWorkspaceOpenConfiguration configuration];
    configuration.activates = YES;
    [[NSWorkspace sharedWorkspace] openURL:deepLink
                            configuration:configuration
                        completionHandler:^(NSRunningApplication *app, NSError *error) {
        (void)app;
        if (!error) {
            return;
        }
        // 深链失败时把文件夹作为打开的文件 URL 交给宿主应用。
        NSWorkspaceOpenConfiguration *fallbackConfiguration = [NSWorkspaceOpenConfiguration configuration];
        fallbackConfiguration.activates = YES;
        [[NSWorkspace sharedWorkspace] openURLs:folders
                           withApplicationAtURL:hostAppURL
                                  configuration:fallbackConfiguration
                              completionHandler:^(NSRunningApplication *fallbackApp, NSError *fallbackError) {
            (void)fallbackApp;
            (void)fallbackError;
        }];
    }];
}

@end
