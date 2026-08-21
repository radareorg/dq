#import <Foundation/Foundation.h>
#import <objc/message.h>

@interface ReflowMessageTarget : NSObject
- (NSString *)combine:(NSString *)left with:(NSString *)right;
@end

@implementation ReflowMessageTarget
- (NSString *)combine:(NSString *)left with:(NSString *)right {
    return [left stringByAppendingString:right];
}
@end

__attribute__((noinline))
NSString *render_message(
    ReflowMessageTarget *target,
    NSString *left,
    NSString *right) {
    return [target combine:left with:right];
}

__attribute__((noinline))
NSString *render_classic_message(
    ReflowMessageTarget *target,
    NSString *left,
    NSString *right) {
    typedef NSString *(*MessageSend)(id, SEL, NSString *, NSString *);
    MessageSend send = (MessageSend)objc_msgSend;
    return send(target, @selector(combine:with:), left, right);
}

int main(void) {
    @autoreleasepool {
        ReflowMessageTarget *target = [ReflowMessageTarget new];
        NSString *message = render_message(target, @"hello ", @"objc");
        puts(message.UTF8String);
    }
    return 0;
}
