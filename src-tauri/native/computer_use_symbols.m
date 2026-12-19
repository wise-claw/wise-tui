// Read-only icon proposals. Render system symbols locally and compare them
// to connected edge components in one frame. No UI events or image cache.
#import <AppKit/AppKit.h>
#import <ImageIO/ImageIO.h>
#import <simd/simd.h>
#if defined(__aarch64__)
#import <arm_neon.h>
#endif

enum { Side = 20, Samples = Side * Side };
typedef struct { float v[Samples]; float aspect; } Shape;
typedef struct { double x, y, score, runner; } SymbolHit;

// Box-normalize contrast and scale, keeping the aspect ratio separately.
// Absolute correlation permits both light and dark UI themes.
static BOOL Descriptor(const uint8_t *pixels, int stride, int x, int y, int w, int h, Shape *shape) {
    float sum = 0, sq = 0;
    // Reuse the same subpixel sampling grid on every row.
    int left[Side], right[Side];
    float fraction[Side];
    for (int i = 0; i < Side; i++) {
        float sx = fmaxf(0, (i + 0.5f) * w / Side - 0.5f);
        left[i] = (int)sx;
        right[i] = MIN(left[i]+1, w-1);
        fraction[i] = sx - left[i];
    }
    for (int j = 0; j < Side; j++) {
        float sy = fmaxf(0, (j + 0.5f) * h / Side - 0.5f);
        int top = (int)sy, bottom = MIN(top + 1, h - 1);
        const uint8_t *a = pixels + (y + top) * stride + x;
        const uint8_t *b = pixels + (y + bottom) * stride + x;
        for (int i = 0; i < Side; i++) {
            int l = left[i], r = right[i];
            float p = a[l] + fraction[i] * (a[r]-a[l]);
            float q = b[l] + fraction[i] * (b[r]-b[l]);
            float value = p + (sy-top) * (q-p);
            shape->v[j * Side + i] = value;
            sum += value;
            sq += value * value;
        }
    }
    float variance = sq - sum * sum / Samples;
    if (variance < Samples * 64.f) return NO;
    float norm = 1.0f / sqrtf(variance);
    for (int i = 0; i < Samples; i++) shape->v[i] = (shape->v[i] - sum / Samples) * norm;
    shape->aspect = (float)w / h;
    return YES;
}

// Non-AppKit toolbars use different tooth counts. Sample a
// procedural gear at subpixel resolution, independent of screen scale.
static BOOL Gear(Shape *shape, int teeth, double phase) {
    enum { N = 80 };
    uint8_t mask[N*N];
    double pitch = 2*M_PI/teeth;
    // Narrow the teeth as pitch decreases, leaving the hub unchanged.
    double width = sqrt(6.0/teeth);
    for (int y=0; y<N; y++) for (int x=0; x<N; x++) {
        double u=(2*x+1-N)/(double)N, v=(2*y+1-N)/(double)N;
        double r=hypot(u,v), angle=fabs(remainder(atan2(u,v)-phase,pitch));
        double side=r*sin(angle), tip=r*cos(angle);
        bool outer = r<=0.73 || (side<=0.28*width && tip<=1.0);
        bool inner = r<=0.58 || (side<=0.13*width && tip<=0.85);
        mask[y*N+x] = ((outer && !inner) || fabs(r-0.30)<=0.075) ? 255 : 0;
    }
    return Descriptor(mask,N,0,0,N,N,shape);
}

static BOOL RenderReference(NSString *name, Shape *result) {
    if ([name isEqualToString:@"@gear6"] || [name isEqualToString:@"@gear8"]) {
        bool eight = [name isEqualToString:@"@gear8"];
        return Gear(result, eight ? 8 : 6, eight ? M_PI/8 : 0);
    }
    // The app being inspected may show a Latin "Aa" even when AppKit
    // localizes the host's textformat symbol. Cache each variant separately.
    bool latin = [name isEqualToString:@"@latinformat"];
    bool bold = !latin && [name hasPrefix:@"@"];
    if (latin) name = @"textformat";
    if ([name isEqualToString:@"@boldstar"]) name = @"star";
    else if ([name isEqualToString:@"@boldspeaker"]) name = @"speaker.wave.3";
    else if (bold) return NO;
    NSImage *symbol = [NSImage imageWithSystemSymbolName:name accessibilityDescription:nil];
    if (latin) {
        if (@available(macOS 14.0, *))
            symbol = [symbol imageWithLocale:[NSLocale localeWithLocaleIdentifier:@"en"]];
        else return NO;
    }
    NSImageSymbolConfiguration *config = [NSImageSymbolConfiguration configurationWithPointSize:32
        weight:(bold ? NSFontWeightBold : NSFontWeightRegular)];
    __attribute__((objc_precise_lifetime)) NSImage *image = [symbol imageWithSymbolConfiguration:config];
    // Rasterize in a fixed offscreen space. AppKit otherwise asks the
    // current screen for its backing scale, unrelated to the captured window.
    NSAffineTransform *transform = [NSAffineTransform transform];
    [transform scaleBy:2.0];
    CGImageRef cg = [image CGImageForProposedRect:NULL context:nil hints:@{NSImageHintCTM:transform}];
    if (!cg) return NO;
    uint8_t mask[96 * 96] = {0};
    CGContextRef ctx = CGBitmapContextCreate(mask, 96, 96, 8, 96, NULL, (CGBitmapInfo)kCGImageAlphaOnly);
    if (!ctx) return NO;
    double scale = 80.0 / MAX(CGImageGetWidth(cg), CGImageGetHeight(cg));
    CGContextDrawImage(ctx, CGRectMake(8, 8, CGImageGetWidth(cg)*scale, CGImageGetHeight(cg)*scale), cg);
    CGContextRelease(ctx);
    int x0 = 96, y0 = 96, x1 = -1, y1 = -1;
    for (int y = 0; y < 96; y++) for (int x = 0; x < 96; x++) {
        if (mask[y*96+x] < 90) continue;
        x0 = MIN(x0,x); x1 = MAX(x1,x); y0 = MIN(y0,y); y1 = MAX(y1,y);
    }
    return x1 > x0 && y1 > y0 && Descriptor(mask, 96, x0, y0, x1-x0+1, y1-y0+1, result);
}

// Only cache valid, fixed-scale system templates. Never retain window
// pixels, matching coordinates, unknown symbol names or user instructions.
static BOOL Reference(NSString *name, Shape *result) {
    static NSCache<NSString *, NSData *> *cache;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        cache = [NSCache new];
        cache.countLimit = 128;
    });
    NSData *cached = [cache objectForKey:name];
    if (cached) {
        [cached getBytes:result length:sizeof(*result)];
        return YES;
    }
    if (!RenderReference(name, result)) return NO;
    [cache setObject:[NSData dataWithBytes:result length:sizeof(*result)] forKey:name];
    return YES;
}

void wise_symbol_prime(const char *name) {
    @autoreleasepool {
        @try {
            Shape reference;
            Reference([NSString stringWithUTF8String:name], &reference);
        } @catch (NSException *error) {
            // A warmup miss has no effect on a subsequent lookup.
        }
    }
}

// Independent accumulators let the CPU overlap multiply-adds across
// samples. Shape arrays include a trailing aspect and can be unaligned.
static inline float Correlation(const float *a, const float *b) {
    _Static_assert(Samples % 16 == 0, "descriptor must contain full vector blocks");
    simd_float4 sums[4] = {0};
    for (int i = 0; i < Samples; i += 16) {
        simd_float4 lhs[4], rhs[4];
        memcpy(lhs, a+i, sizeof(lhs));
        memcpy(rhs, b+i, sizeof(rhs));
        for (int j = 0; j < 4; j++) sums[j] += lhs[j] * rhs[j];
    }
    return simd_reduce_add((sums[0] + sums[1]) + (sums[2] + sums[3]));
}

// A second scale for outlines whose thin strokes move by a pixel under
// rasterization. Low-pass before decimation. The two scales must agree
// on polarity and the fine-scale match must explain part of the contour.
enum { Half = Side / 2, Small = Half * Half };
typedef struct { float v[Small]; } Coarse;
typedef enum { Single, Stacked, Baseline, Parallel } Layout;
typedef struct { Coarse coarse; Layout layout; bool enabled, isolated; } Profile;

static void Reduce(const Shape *shape, Coarse *out) {
    float rows[Side][Half];
    for (int j=0; j<Side; j++) for (int x=0; x<Half; x++) {
        const float *p = shape->v + j*Side;
        int i = 2*x;
        rows[j][x] = 3*(p[i]+p[i+1]) + 2*(p[MAX(i-1,0)]+p[MIN(i+2,Side-1)])
                   + p[MAX(i-2,0)] + p[MIN(i+3,Side-1)];
    }
    float ss = 0;
    for (int y=0; y<Half; y++) for (int x=0; x<Half; x++) {
        int j = 2*y;
        float v = 3*(rows[j][x]+rows[j+1][x])
                + 2*(rows[MAX(j-1,0)][x]+rows[MIN(j+2,Side-1)][x])
                + rows[MAX(j-2,0)][x] + rows[MIN(j+3,Side-1)][x];
        out->v[y*Half+x] = v;
        ss += v*v;
    }
    float factor = 1.f/sqrtf(fmaxf(ss, 0.01f));
    for (int i=0; i<Small; i++) out->v[i] *= factor;
}

static bool Configure(const char *name, const Shape *ref, Profile *profile) {
    if (!strcmp(name, "questionmark") || !strcmp(name, "square.and.arrow.up"))
        profile->layout = Stacked;
    else if (!strcmp(name, "textformat") || !strcmp(name, "@latinformat")) profile->layout = Baseline;
    else if (!strcmp(name, "pause.fill")) profile->layout = Parallel;
    else if (strcmp(name, "@gear6") && strcmp(name, "@gear8") &&
             strcmp(name, "@boldstar") && strcmp(name, "@boldspeaker") &&
             strcmp(name, "arrow.down.to.line") && strcmp(name, "arrow.uturn.backward") &&
             strcmp(name, "arrow.uturn.forward") && strcmp(name, "photo.on.rectangle") &&
             strcmp(name, "icloud.and.arrow.down")) return false;
    profile->isolated = profile->layout != Single && strcmp(name, "square.and.arrow.up");
    profile->enabled = true;
    Reduce(ref, &profile->coarse);
    return true;
}

static float MultiScale(float fine, const Coarse *coarse, const Profile *ref) {
    simd_float4 sum = {0};
    _Static_assert(Small % 4 == 0, "coarse descriptor needs full vectors");
    for (int i=0; i<Small; i+=4) {
        simd_float4 a, b;
        memcpy(&a, coarse->v+i, sizeof(a));
        memcpy(&b, ref->coarse.v+i, sizeof(b));
        sum += a*b;
    }
    return fmaxf(fabsf(fine), fabsf(0.3f*fine + 0.7f*simd_reduce_add(sum)));
}

// A text run can include "Aa", "ll" or "?". Require clear space on both
// sides of letter-like controls. Inspect the original component bounds,
// independent of the inset used for subpixel descriptor alignment.
typedef struct { const uint8_t *p; int stride, x, y, w, h; } Patch;

static bool Isolated(const Patch *box) {
    int margin = MAX(3, box->h/4);
    if (box->x<margin || box->x+box->w+margin>box->stride) return false;
    int busy = 0;
    for (int y=box->h/5; y<box->h-box->h/5; y++) {
        const uint8_t *row = box->p + (box->y+y)*box->stride + box->x;
        for (int i=1; i<=margin; i++) {
            if (abs(row[-i]-row[-1])>=24 || abs(row[box->w-1+i]-row[box->w])>=24) {
                if (++busy>box->h/10) return false;
                break;
            }
        }
    }
    return true;
}

static bool ParallelBars(const Patch *box) {
    // Absolute correlation also likes a single inverted T. Check both
    // bars against the background outside the component as well as the
    // gap between them. Isolated() guarantees a margin on each side.
    int positive = 0, negative = 0;
    for (int y=box->h/5; y<box->h-box->h/5; y++) {
        const uint8_t *p = box->p + (box->y+y)*box->stride + box->x;
        int gap = p[box->w/2], edge = (p[-1]+p[box->w])/2;
        int a = p[box->w/4], b = p[box->w-1-box->w/4];
        positive += MIN(a,b)-MAX(edge,gap)>=24;
        negative += MIN(edge,gap)-MAX(a,b)>=24;
    }
    return MAX(positive,negative)*5 >= (box->h-2*(box->h/5))*4;
}

static void Compare(Shape *shape, Shape *refs, SymbolHit *hits, size_t count, double x, double y,
                    const Profile *profiles, Layout layout, const Patch *box) {
    Coarse coarse;
    bool ready = false;
    for (size_t k = 0; k < count; k++) {
        if (!refs[k].aspect || (layout && profiles[k].layout != layout)) continue;
        float ratio = shape->aspect / refs[k].aspect;
        if (ratio < 0.72f || ratio > 1.39f) continue;
        float dot = Correlation(shape->v, refs[k].v);
        float similarity = fabsf(dot);
        if (profiles && profiles[k].enabled && similarity >= 0.38f) {
            if (!ready) { Reduce(shape, &coarse); ready = true; }
            similarity = MultiScale(dot, &coarse, profiles+k);
        }
        double score = similarity * sqrtf(MIN(ratio, 1.f / ratio));
        SymbolHit *best = hits + k;
        if (score < 0.4 || score <= best->runner) continue;
        if (profiles && profiles[k].isolated && score>=0.6) {
            if (!Isolated(box)) continue;
            if (profiles[k].layout == Parallel && !ParallelBars(box)) continue;
        }
        BOOL same = fabs(x - best->x) < 4 && fabs(y - best->y) < 4;
        if (score > best->score) {
            if (!same) best->runner = best->score;
            best->score = score; best->x = x; best->y = y;
        } else if (!same) best->runner = score;
    }
}

// A dash by itself is also punctuation. Only accept it when a square
// and a cross corroborate the same window-control strip. Collect across
// the entire frame (including floating windows), never a fixed corner.
enum { Minimize, Maximize, Restore, Close, Increase, Decrease, Previous, Play, Next,
       ControlCount, MaxMarks = 96 };
typedef struct { double x, y, size, score; } Mark;
typedef struct {
    Shape templates[ControlCount];
    Mark marks[ControlCount][MaxMarks];
    int lengths[ControlCount];
    bool overflow[ControlCount];
    bool window, pair, media;
} Controls;

// Normalized geometry for common non-SF glyphs. Scale and polarity are
// handled by the same sampler as the system templates. Only the bold
// plus is also a standalone variant of an ordinary system symbol.
static void Outline(int kind, Shape *shape) {
    uint8_t mask[Side * Side];
    for (int y = 0; y < Side; y++) for (int x = 0; x < Side; x++) {
        double u = (x + 0.5) / Side, v = (y + 0.5) / Side;
        bool ink;
        if (kind == Restore) {
            bool front = u < 0.8 && v >= 0.2;
            ink = front ? (u < 0.1 || u >= 0.7 || v < 0.3 || v >= 0.9)
                        : (u >= 0.2 && v < 0.8 && (u < 0.3 || u >= 0.9 || v < 0.1 || v >= 0.7));
        } else if (kind == Increase) {
            ink = fabs(u - 0.5) < 0.1 || fabs(v - 0.5) < 0.1;
        } else {
            if (kind == Previous) u = 1.0 - u;
            ink = u >= 0.9 || u + 1.5 * fabs(v - 0.5) < 0.75;
        }
        mask[y * Side + x] = ink ? 255 : 0;
    }
    Descriptor(mask, Side, 0, 0, Side, Side, shape);
}

// Check a full stroke against both outer edges. A dotted line or
// textured patch is insufficient. Swapping strides tests a vertical bar.
static bool Stroke(const uint8_t *a, int step, int across, int length, int thickness) {
    const uint8_t *b = a + (thickness-1)*across;
    for (int row=1; row<thickness-1; row++) {
        const uint8_t *line = a + row*across;
        int contrast = 0;
        for (int i=step; i<(length-1)*step; i+=step) {
            if (line[i] > MAX(a[i],b[i])+30) contrast++;
            if (line[i]+30 < MIN(a[i],b[i])) contrast--;
        }
        if (abs(contrast)*4 >= 3*(length-2)) return true;
    }
    return false;
}

static void Record(Controls *c, int kind, Mark mark) {
    if (c->lengths[kind] == MaxMarks) { c->overflow[kind] = true; return; }
    c->marks[kind][c->lengths[kind]++] = mark;
}

static bool Aligned(Mark dash, Mark glyph) {
    return fabs(dash.y-glyph.y) <= dash.size*0.2 &&
           fabs(dash.size-glyph.size) <= dash.size*0.25;
}

// Search the observed layout, never a particular screen corner. Repeated
// or incomplete groups abstain. A restore glyph must not authorize maximize.
static void ResolveTriplet(Controls *c, int left, int center, int right, SymbolHit *out) {
    bool window = left == Minimize;
    if (c->overflow[left] || c->overflow[center] || c->overflow[right] ||
        (window && c->overflow[Restore])) return;
    Mark strip[3];
    bool found = false, restore = false;
    for (int i=0; i<c->lengths[left]; i++) {
        Mark a = c->marks[left][i];
        for (int j=0; j<c->lengths[center]+(window ? c->lengths[Restore] : 0); j++) {
            bool overlap = j >= c->lengths[center];
            Mark b = overlap ? c->marks[Restore][j-c->lengths[center]] : c->marks[center][j];
            double step = b.x-a.x;
            if (!(window ? Aligned(a,b) : (fabs(b.y-a.y) <= a.size*0.2 &&
                  b.size >= a.size*0.8 && b.size <= a.size*1.6))) continue;
            // A dash box includes one gradient pixel on each side.
            if (step < (window ? (a.size-2)*2 : a.size*1.5) || step > a.size*6) continue;
            for (int k=0; k<c->lengths[right]; k++) {
                Mark d = c->marks[right][k];
                if (!Aligned(a,d) || fabs(d.x-b.x-step) > step*0.08) continue;
                if (found) return;
                found = true; restore = overlap;
                strip[0] = a; strip[1] = b; strip[2] = d;
            }
        }
    }
    if (!found) return;
    int kinds[] = {left, center, right};
    double score = MIN(strip[0].score, MIN(strip[1].score, strip[2].score));
    for (int i=0; i<3; i++) {
        if (restore && i == 1) continue;
        out[kinds[i]] = (SymbolHit){strip[i].x,strip[i].y,score,0};
    }
}

static void ResolvePair(Controls *c, SymbolHit *out) {
    if (c->overflow[Increase] || c->overflow[Minimize]) return;
    bool found = false;
    Mark plus, minus;
    for (int i=0; i<c->lengths[Increase]; i++) {
        Mark a = c->marks[Increase][i];
        for (int j=0; j<c->lengths[Minimize]; j++) {
            Mark b = c->marks[Minimize][j];
            double dx = fabs(a.x-b.x), dy = fabs(a.y-b.y);
            double step = MAX(dx,dy) / a.size;
            if (MIN(dx,dy) > a.size*0.15 || fabs(a.size-b.size) > a.size*0.2 ||
                step < 1.5 || step > 4) continue;
            if (found) return;
            plus = a; minus = b; found = true;
        }
    }
    if (found) {
        out[Increase] = (SymbolHit){plus.x,plus.y,plus.score,0};
        out[Decrease] = (SymbolHit){minus.x,minus.y,plus.score,0};
    }
}

// At high DPI the vertical skip bar is often disconnected from its
// triangle. Anchor a square on that stroke, facing inwards, and verify
// the entire glyph before considering it in a transport group.
static void SplitSkip(const uint8_t *p, int w, int left, int top, int bw, int bh, Controls *c) {
    if (!Stroke(p+top*w+left,w,1,bh,bw)) return;
    for (int side=0; side<2; side++) {
        int x = side ? left+bw-bh : left;
        if (x<0 || x+bh>w) continue;
        int kind = side ? Next : Previous;
        SymbolHit hit = {0};
        Shape shape;
        for (int inset=0; inset<=2; inset++) {
            if (Descriptor(p,w,x+inset,top+inset,bh-2*inset,bh-2*inset,&shape))
                Compare(&shape,c->templates+kind,&hit,1,x+bh*0.5,top+bh*0.5,NULL,Single,NULL);
        }
        if (hit.score >= 0.82) Record(c,kind,(Mark){hit.x,hit.y,bh,hit.score});
    }
}

// Two-row run-length connected components. A pixel belongs to the same
// 8-connected component if its run overlaps a previous run (including a
// one-pixel diagonal). Only roots still touching the current row survive.
typedef struct { int left, right, id; } Run;
typedef struct { int left, right, top, pixels, parent, next; } EdgeComponent;

static inline int Root(EdgeComponent *items, int id) {
    while (items[id].parent != id) {
        items[id].parent = items[items[id].parent].parent;
        id = items[id].parent;
    }
    return id;
}

// Components are emitted in order of increasing bottom edge.
// A fixed recent window is enough for short detached strokes. If it
// overflows inside the search radius, suppress the multipart templates
// rather than discard a possible second match and claim uniqueness.
enum { Recent = 256, MaxGap = 16 };
typedef struct { int x,y,w,h; } Part;
typedef struct {
    Part parts[Recent];
    int total, candidates;
    unsigned layouts;
    bool overflow;
} Fragments;

static void JoinParts(Fragments *f, Part a, const uint8_t *p, int stride, Shape *refs,
                      const Profile *profiles, SymbolHit *hits, size_t count) {
    if (f->overflow || a.w<4 || a.h<4 || a.w>96 || a.h>96) return;
    int bottom = a.y+a.h;
    for (int n=1; n<=MIN(f->total,Recent); n++) {
        Part b = f->parts[(f->total-n)%Recent];
        int base = b.y+b.h;
        if (base < a.y-MaxGap) break;
        if (n==Recent && f->total>Recent) { f->overflow = true; return; }
        if (abs(a.x-b.x)>112) continue;
        int left = MIN(a.x,b.x), top = MIN(a.y,b.y);
        int w = MAX(a.x+a.w,b.x+b.w)-left, h = bottom-top;
        if (w<10 || h<10 || w>112 || h>112 || w>2*h || h>2*w) continue;
        Layout layout;
        int gap = MAX(a.x-b.x-b.w,b.x-a.x-a.w);
        if (abs(2*a.x+a.w-2*b.x-b.w)<=w/4 && b.y<a.y && base<bottom &&
            a.y-base<=h/4 && MAX(a.h,b.h)<h) {
            layout = Stacked;
        } else if (gap>=0 && gap<=w/5 && bottom-base<=h/8 && MIN(a.h,b.h)*2>=h) {
            // Distinguish equal vertical bars from a pair of mixed-case glyphs.
            if (abs(a.h-b.h)<=h/8 && abs(a.w-b.w)<=w/8 && MAX(a.w,b.w)*2<h)
                layout = Parallel;
            else if (abs(a.h-b.h)>h/8 && MAX(a.w,b.w)*2>=h)
                layout = Baseline;
            else continue;
        } else continue;
        if (!(f->layouts & (1u<<layout))) continue;
        if (++f->candidates>4096) { f->overflow = true; return; }
        for (int inset=0; inset<=2; inset++) {
            Shape shape;
            if (Descriptor(p,stride,left+inset,top+inset,w-2*inset,h-2*inset,&shape))
                Compare(&shape,refs,hits,count,left+w*0.5,top+h*0.5,profiles,layout,
                        &(Patch){p,stride,left,top,w,h});
        }
    }
    f->parts[f->total++%Recent] = a;
}

static BOOL Search(const uint8_t *p, int w, int h, Shape *refs, SymbolHit *hits, size_t count, Controls *controls,
                   const Profile *profiles) {
    Fragments parts = {0};
    if (profiles) for (size_t k=0; k<count; k++)
        if (profiles[k].layout) parts.layouts |= 1u<<profiles[k].layout;
    // Runs are separated by at least one zero. Each row has at most w/2
    // runs, so even before merging, the two rows need at most w labels.
    size_t bytes = w * (2*sizeof(EdgeComponent) + sizeof(Run) + 1);
    __attribute__((objc_precise_lifetime)) NSMutableData *storage = [NSMutableData dataWithLength:bytes];
    EdgeComponent *items = storage.mutableBytes;
    if (!items) return NO;
    EdgeComponent *carry = items+w;
    Run *prev = (Run *)(carry+w), *curr = prev+w/2;
    uint8_t *edge = (uint8_t *)(curr+w/2);
    int active = 0, previous = 0;
    // Reject impossible aspect ratios before building a 400-sample
    // descriptor. Group-only requests do not need any non-square shapes.
    float minAspect = INFINITY, maxAspect = 0;
    for (size_t i = 0; i < count; i++) if (refs[i].aspect > 0) {
        minAspect = MIN(minAspect, refs[i].aspect);
        maxAspect = MAX(maxAspect, refs[i].aspect);
    }
    int candidates = 0, bars = 0;
    // The last, empty row flushes every remaining root.
    for (int y=1; y<h; y++) {
        int total = 0, start = 0;
        if (y < h-1) {
            const uint8_t *row = p + y*w;
            int x = 1;
#if defined(__aarch64__)
            const uint8x16_t thresh = vdupq_n_u8(52);
            const uint8x16_t ones = vdupq_n_u8(1);
            for (; x + 16 <= w - 1; x += 16) {
                uint8x16_t dx = vabdq_u8(vld1q_u8(row + x - 1), vld1q_u8(row + x + 1));
                uint8x16_t dy = vabdq_u8(vld1q_u8(row + x - w), vld1q_u8(row + x + w));
                uint8x16_t mask = vandq_u8(vcgeq_u8(vqaddq_u8(dx, dy), thresh), ones);
                vst1q_u8(edge + x, mask);
            }
#endif
            for (; x<w-1; x++) {
                edge[x] = abs(row[x-1]-row[x+1]) + abs(row[x-w]-row[x+w]) >= 52;
            }
            for (int x=1; x<w-1; x++) {
                const uint8_t *first = memchr(edge+x, 1, w-1-x);
                if (!first) break;
                int left = x = (int)(first-edge);
                while (edge[x+1]) x++;
                while (start < previous && prev[start].right < left-1) start++;
                int id = -1;
                for (int j=start; j<previous && prev[j].left <= x+1; j++) {
                    int root = Root(items, prev[j].id);
                    if (id < 0) { id = root; continue; }
                    if (root == id) continue;
                    // Merge smaller components into larger ones, even if
                    // several runs above already belong to the same root.
                    if (items[root].pixels > items[id].pixels) {
                        int temp = id; id = root; root = temp;
                    }
                    items[root].parent = id;
                    items[id].left = MIN(items[id].left, items[root].left);
                    items[id].right = MAX(items[id].right, items[root].right);
                    items[id].top = MIN(items[id].top, items[root].top);
                    items[id].pixels += items[root].pixels;
                }
                if (id < 0) {
                    id = active++;
                    items[id] = (EdgeComponent){left,x,y,0,id,-1};
                }
                items[id].left = MIN(items[id].left,left);
                items[id].right = MAX(items[id].right,x);
                items[id].pixels += x-left+1;
                curr[total++] = (Run){left,x,id};
            }
        }
        int kept = 0;
        for (int j=0; j<total; j++) {
            EdgeComponent *root = items + Root(items, curr[j].id);
            if (root->next < 0) {
                carry[kept] = *root;
                carry[kept].parent = kept;
                root->next = kept++;
            }
            curr[j].id = root->next;
        }
        for (int j=0; j<active; j++) {
            EdgeComponent c = items[j];
            if (c.parent != j || c.next >= 0) continue;
            int x0=c.left, x1=c.right, y0=c.top, y1=y-1, length=c.pixels;
            int bw=x1-x0+1, bh=y1-y0+1;
            if (controls && (controls->window || controls->pair) && bw>=9 && bw<=64 && bh>=3 && bh<=MAX(4,bw/3) && Stroke(p+y0*w+x0,1,w,bw,bh)) {
                Record(controls, Minimize, (Mark){x0+bw*0.5,y0+bh*0.5,bw,1});
            }
            if (controls && controls->media && bh>=9 && bh<=64 && bw>=3 && bw<=MIN(8,bh/3)) {
                if (++bars <= 1024) SplitSkip(p,w,x0,y0,bw,bh,controls);
                else controls->overflow[Previous] = true;
            }
            if (parts.layouts && length>=9)
                JoinParts(&parts,(Part){x0,y0,bw,bh},p,w,refs,profiles,hits,count);
            if (bw<9 || bh<9 || bw>112 || bh>112 || length<22) continue;
            if (++candidates > 12000) return NO;
            Shape shape;
            SymbolHit local[ControlCount] = {0};
            bool square = controls && bw<=64 && abs(bw-bh)<=bw/5;
            for (int inset=0; inset<=2; inset++) {
                float aspect = (float)(bw-2*inset) / (bh-2*inset);
                bool regular = maxAspect > 0 && aspect/maxAspect <= 1.39f && aspect/minAspect >= 0.72f;
                if (!regular && !square) continue;
                if (Descriptor(p, w, x0+inset, y0+inset, bw-2*inset, bh-2*inset, &shape)) {
                    if (regular) Compare(&shape, refs, hits, count, x0+bw*0.5, y0+bh*0.5, profiles, Single,
                                         &(Patch){p,w,x0,y0,bw,bh});
                    if (square) Compare(&shape, controls->templates, local, ControlCount, x0+bw*0.5, y0+bh*0.5, NULL, Single, NULL);
                }
            }
            if (square && controls->pair) {
                if (local[Decrease].score > local[Increase].score) local[Increase] = local[Decrease];
                local[Decrease].score = 0;
            }
            if (square) for (int k=0; k<ControlCount; k++) {
                if (local[k].score >= (k == Increase ? 0.82 : 0.74))
                    Record(controls, k, (Mark){local[k].x,local[k].y,bw,local[k].score});
            }
        }
        EdgeComponent *tmp = items; items = carry; carry = tmp;
        Run *old = prev; prev = curr; curr = old;
        active = kept; previous = total;
    }
    if (parts.overflow) for (size_t k=0; k<count; k++)
        if (profiles[k].layout) hits[k] = (SymbolHit){0};
    return YES;
}

// Both shape search and the OCR-relative control detector use this exact
// coordinate space. The caller owns the output for the duration of the call.
bool wise_gray_pixels(const uint8_t *bytes, size_t length, int w, int h,
                      uint8_t *out, size_t capacity) {
    if (!bytes || !length || length > 24*1024*1024 || !out ||
        w < 1 || h < 1 || w > 16384 || h > 16384 || w > 16000000/h || capacity < (size_t)w*h)
        return false;
    @autoreleasepool {
        @try {
            NSData *data = [NSData dataWithBytesNoCopy:(void *)bytes length:length freeWhenDone:NO];
            CGImageSourceRef src = CGImageSourceCreateWithData((__bridge CFDataRef)data, NULL);
            if (!src) return false;
            NSDictionary *info = CFBridgingRelease(CGImageSourceCopyPropertiesAtIndex(src, 0, NULL));
            BOOL valid = [info[(__bridge NSString *)kCGImagePropertyPixelWidth] integerValue] == w &&
                         [info[(__bridge NSString *)kCGImagePropertyPixelHeight] integerValue] == h;
            CGImageRef image = valid ? CGImageSourceCreateImageAtIndex(src, 0, NULL) : NULL;
            CFRelease(src);
            if (!image) return false;
            CGColorSpaceRef space = CGColorSpaceCreateDeviceGray();
            if (!space) { CGImageRelease(image); return false; }
            CGContextRef canvas = CGBitmapContextCreate(out, w, h, 8, w, space, (CGBitmapInfo)kCGImageAlphaNone);
            CGColorSpaceRelease(space);
            if (canvas) CGContextDrawImage(canvas, CGRectMake(0, 0, w, h), image);
            CGImageRelease(image);
            if (!canvas) return false;
            CGContextRelease(canvas);
            return true;
        } @catch (NSException *e) { return false; }
    }
}

bool wise_symbol_points(const uint8_t *bytes, size_t length, int w, int h,
                        const char *const *names, size_t count, SymbolHit *hits) {
    if (!bytes || !names || !hits || !length || length > 24*1024*1024 ||
        !count || count > 64 || w < 9 || h < 9 || w > 16384 || h > 16384 || w > 16000000/h) return false;
    @autoreleasepool {
        @try {
            // Interned templates, shared across the batch.
            __attribute__((objc_precise_lifetime)) NSMutableData *storage =
                [NSMutableData dataWithLength:count * (sizeof(Shape) + sizeof(Profile))];
            Shape *refs = storage.mutableBytes;
            if (!refs) return false;
            Profile *profiles = (Profile *)(refs + count);
            BOOL any = NO, needGroups = NO, multiScale = NO;
            int kinds[64];
            Controls controls = {0};
            for (size_t k=0; k<count; k++) {
                int kind = -1;
                if (!strcmp(names[k], "@minimize")) kind = Minimize;
                else if (!strcmp(names[k], "@maximize")) kind = Maximize;
                else if (!strcmp(names[k], "@close")) kind = Close;
                else if (!strcmp(names[k], "@increase")) kind = Increase;
                else if (!strcmp(names[k], "@decrease")) kind = Decrease;
                else if (!strcmp(names[k], "@previous")) kind = Previous;
                else if (!strcmp(names[k], "@play")) kind = Play;
                else if (!strcmp(names[k], "@next")) kind = Next;
                kinds[k] = kind;
                if (!strcmp(names[k], "@boldplus")) {
                    Outline(Increase, refs+k);
                    any = YES;
                } else if (kind < 0) {
                    if (Reference([NSString stringWithUTF8String:names[k]], refs+k)) {
                        multiScale |= Configure(names[k], refs+k, profiles+k);
                        any = YES;
                    }
                } else if (kind <= Close) controls.window = true;
                else if (kind <= Decrease) controls.pair = true;
                else controls.media = true;
            }
            if (controls.window) {
                controls.window = Reference(@"square", controls.templates+Maximize) &&
                                  Reference(@"xmark", controls.templates+Close);
                Outline(Restore, controls.templates+Restore);
            }
            if (controls.pair) {
                Outline(Increase, controls.templates+Increase);
                // Dash candidates come from stroke continuity. Reuse the
                // empty minus template slot for the thinner plus variant.
                Reference(@"plus", controls.templates+Decrease);
            }
            if (controls.media) {
                controls.media = Reference(@"play.fill", controls.templates+Play);
                Outline(Previous, controls.templates+Previous);
                Outline(Next, controls.templates+Next);
            }
            needGroups = controls.window || controls.pair || controls.media;
            any |= needGroups;
            if (!any) return false;
            NSMutableData *gray = [NSMutableData dataWithLength:w*h];
            if (!wise_gray_pixels(bytes, length, w, h, gray.mutableBytes, gray.length)) return false;
            if (!Search(gray.bytes, w, h, refs, hits, count, needGroups ? &controls : NULL,
                        multiScale ? profiles : NULL)) return false;
            if (needGroups) {
                SymbolHit groups[ControlCount] = {0};
                if (controls.window) ResolveTriplet(&controls, Minimize, Maximize, Close, groups);
                if (controls.media) ResolveTriplet(&controls, Previous, Play, Next, groups);
                if (controls.pair) ResolvePair(&controls, groups);
                for (size_t k=0; k<count; k++) if (kinds[k]>=0) hits[k] = groups[kinds[k]];
            }
            return true;
        } @catch (NSException *e) { return false; }
    }
}
