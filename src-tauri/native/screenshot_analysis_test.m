#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreText/CoreText.h>
#import <ImageIO/ImageIO.h>
#include <stdio.h>
extern char *wise_analyze_screenshot(const unsigned char *, size_t, int);
extern void wise_free_screenshot_analysis(char *);
static void DrawText(CGContextRef context, NSString *text, CGFloat top) {
  CTFontRef font = CTFontCreateWithName(CFSTR("Helvetica"), 44, NULL);
  NSDictionary *attrs = @{(__bridge NSString *)kCTFontAttributeName: (__bridge id)font};
  NSAttributedString *str = [[NSAttributedString alloc] initWithString:text attributes:attrs];
  CTLineRef line = CTLineCreateWithAttributedString((__bridge CFAttributedStringRef)str);
  CGContextSetTextPosition(context, 80, 3000 - top - 50);
  CTLineDraw(line, context);
  CFRelease(line); CFRelease(font);
}
int main(void) { @autoreleasepool {
  size_t width=1000, height=3000;
  CGColorSpaceRef color=CGColorSpaceCreateDeviceRGB();
  CGContextRef ctx=CGBitmapContextCreate(NULL,width,height,8,width*4,color,kCGImageAlphaPremultipliedLast);
  CGColorSpaceRelease(color); if(!ctx)return 1;
  CGContextSetRGBFillColor(ctx,1,1,1,1); CGContextFillRect(ctx,CGRectMake(0,0,width,height));
  CGContextSetRGBFillColor(ctx,0,0,0,1);
  DrawText(ctx,@"ALPHA 1768",80); DrawText(ctx,@"BRAVO 4521",1120); DrawText(ctx,@"CHARLIE 7392",1200); DrawText(ctx,@"DELTA 2456",2250); DrawText(ctx,@"ECHO 8991",2900);
  CGImageRef image=CGBitmapContextCreateImage(ctx); CGContextRelease(ctx);
  NSMutableData *data=[NSMutableData data]; CGImageDestinationRef dest=CGImageDestinationCreateWithData((__bridge CFMutableDataRef)data,CFSTR("public.png"),1,NULL);
  CGImageDestinationAddImage(dest,image,NULL); CGImageDestinationFinalize(dest); CFRelease(dest); CGImageRelease(image);
  char *result=wise_analyze_screenshot(data.bytes,data.length,0); if(!result)return 2;
  NSData *json=[NSData dataWithBytes:result length:strlen(result)]; wise_free_screenshot_analysis(result);
  NSDictionary *out=[NSJSONSerialization JSONObjectWithData:json options:0 error:NULL];
  NSArray *lines=out[@"lines"]; if(!lines || [out[@"width"] intValue]!=1000 || [out[@"height"] intValue]!=3000 || [out[@"regions"] count]!=0){ fprintf(stderr,"invalid result %s\n",[[out description] UTF8String]);return 3; }
  for (NSDictionary *line in lines) {
    double x=[line[@"x"] doubleValue], y=[line[@"y"] doubleValue];
    double w=[line[@"width"] doubleValue], h=[line[@"height"] doubleValue];
    if (x<0 || y<0 || w<=0 || h<=0 || x+w>1000.01 || y+h>3000.01) return 7;
  }
  for(NSString *word in @[@"ALPHA",@"BRAVO",@"CHARLIE",@"DELTA",@"ECHO"]){
    int count=0; for(NSDictionary *line in lines){if([[line[@"text"] uppercaseString] containsString:word])count++;}
    if(count!=1){fprintf(stderr,"expected %s exactly once, got %d\n",word.UTF8String,count); for(NSDictionary *line in lines)fprintf(stderr,"%s at %.0f\n",[line[@"text"] UTF8String],[line[@"y"] doubleValue]);return 4;}
  }
  puts("native OCR: five lines across tile boundaries, no duplicates, output coordinates valid");
  char *invalid=wise_analyze_screenshot((const unsigned char *)"broken",6,0);if(!invalid)return 5;
  NSData *invalidData=[NSData dataWithBytes:invalid length:strlen(invalid)];wise_free_screenshot_analysis(invalid);
  if(![NSJSONSerialization JSONObjectWithData:invalidData options:0 error:NULL][@"error"])return 6;
  puts("native OCR: invalid images return an error"); return 0;
}}
