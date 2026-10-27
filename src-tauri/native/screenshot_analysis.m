#import <Foundation/Foundation.h>
#import <Vision/Vision.h>
#import <ImageIO/ImageIO.h>
#include <stdlib.h>
#include <string.h>

// JSON is the only object crossing the Rust/Objective-C boundary. Vision and
// image objects stay in this autorelease pool and never outlive the call.
static char *WiseScreenshotJSON(NSDictionary *value) {
    NSData *json = [NSJSONSerialization dataWithJSONObject:value options:0 error:nil];
    if (!json) return NULL;
    char *result = malloc(json.length + 1);
    if (!result) return NULL;
    memcpy(result, json.bytes, json.length);
    result[json.length] = 0;
    return result;
}

static NSDictionary *WiseScreenshotRect(CGRect box, size_t width, size_t height, size_t offset) {
    return @{ @"x": @(box.origin.x * width),
              @"y": @(offset + (1.0 - CGRectGetMaxY(box)) * height),
              @"width": @(box.size.width * width), @"height": @(box.size.height * height) };
}

char *wise_analyze_screenshot(const unsigned char *bytes, size_t length, int detect_regions) {
    @autoreleasepool {
        @try {
            NSData *data = [NSData dataWithBytes:bytes length:length];
            CGImageSourceRef source = CGImageSourceCreateWithData((__bridge CFDataRef)data, NULL);
            if (!source) return WiseScreenshotJSON(@{ @"error": @"无法读取截图图片" });
            NSDictionary *properties = CFBridgingRelease(CGImageSourceCopyPropertiesAtIndex(source, 0, NULL));
            size_t width = [properties[(__bridge NSString *)kCGImagePropertyPixelWidth] unsignedLongValue];
            size_t height = [properties[(__bridge NSString *)kCGImagePropertyPixelHeight] unsignedLongValue];
            if (!width || !height || height > 30000 || width > 48000000 / height) {
                CFRelease(source);
                return WiseScreenshotJSON(@{ @"error": @"截图尺寸超出文字识别范围" });
            }
            CGImageRef image = CGImageSourceCreateImageAtIndex(source, 0, NULL);
            CFRelease(source);
            if (!image) return WiseScreenshotJSON(@{ @"error": @"无法解码截图图片" });
            // ARC-managed ownership also releases the image if Vision throws.
            __attribute__((objc_precise_lifetime)) id imageOwner = CFBridgingRelease(image);
            (void)imageOwner;
            NSMutableArray *lines = [NSMutableArray array];
            NSMutableArray *regions = [NSMutableArray array];
            // Vision may downsample very tall input and miss small UI text.
            // Moderate overlapping tiles retain legibility in long screenshots.
            const size_t tileLimit = 1280, overlap = 160;
            for (size_t offset = 0; offset < height; offset += tileLimit - overlap) {
                @autoreleasepool {
                    size_t tileHeight = MIN(tileLimit, height - offset);
                    CGImageRef tile = CGImageCreateWithImageInRect(image, CGRectMake(0, offset, width, tileHeight));
                    if (!tile) return WiseScreenshotJSON(@{ @"error": @"无法读取长截图分片" });
                    VNImageRequestHandler *handler = [[VNImageRequestHandler alloc] initWithCGImage:tile options:@{}];
                    CGImageRelease(tile);
                    VNRecognizeTextRequest *text = [[VNRecognizeTextRequest alloc] init];
                    text.recognitionLevel = VNRequestTextRecognitionLevelAccurate;
                    text.usesLanguageCorrection = YES;
                    NSArray *supported = [text supportedRecognitionLanguagesAndReturnError:nil];
                    NSMutableArray *languages = [NSMutableArray array];
                    for (NSString *language in @[@"zh-Hans", @"zh-Hant", @"en-US"]) {
                        if ([supported containsObject:language]) [languages addObject:language];
                    }
                    if (languages.count) text.recognitionLanguages = languages;
                    if (@available(macOS 13.0, *)) text.automaticallyDetectsLanguage = YES;
                    NSError *error = nil;
                    if (![handler performRequests:@[text] error:&error]) {
                        return WiseScreenshotJSON(@{ @"error": error.localizedDescription ?: @"系统文字识别失败" });
                    }
                    for (VNRecognizedTextObservation *observation in text.results) {
                        VNRecognizedText *candidate = [observation topCandidates:1].firstObject;
                        if (!candidate.string.length) continue;
                        NSMutableDictionary *line = [WiseScreenshotRect(observation.boundingBox, width, tileHeight, offset) mutableCopy];
                        double center = [line[@"y"] doubleValue] + [line[@"height"] doubleValue] / 2;
                        // Split overlapping tiles at their midpoint, preserving text
                        // on both sides without duplicating entire lines.
                        if (offset && center < offset + overlap / 2) continue;
                        if (offset + tileHeight < height && center >= offset + tileHeight - overlap / 2) continue;
                        line[@"text"] = candidate.string;
                        line[@"confidence"] = @(candidate.confidence);
                        [lines addObject:line];
                    }
                    if (detect_regions) {
                        VNDetectRectanglesRequest *rectangles = [[VNDetectRectanglesRequest alloc] init];
                        rectangles.maximumObservations = 24;
                        rectangles.minimumAspectRatio = 0.05;
                        rectangles.minimumSize = 0.04;
                        rectangles.minimumConfidence = 0.6;
                        rectangles.quadratureTolerance = 12;
                        // Rectangle detection is supplementary; a failure must not
                        // discard successfully recognized text.
                        if ([handler performRequests:@[rectangles] error:nil]) {
                            for (VNRectangleObservation *observation in rectangles.results) {
                                if (regions.count < 256) [regions addObject:WiseScreenshotRect(observation.boundingBox, width, tileHeight, offset)];
                            }
                        }
                    }
                    if (offset + tileHeight >= height) break;
                }
            }
            return WiseScreenshotJSON(@{ @"width": @(width), @"height": @(height), @"lines": lines, @"regions": regions });
        } @catch (NSException *exception) {
            return WiseScreenshotJSON(@{ @"error": exception.reason ?: @"系统文字识别异常" });
        }
    }
}

void wise_free_screenshot_analysis(char *result) { free(result); }
