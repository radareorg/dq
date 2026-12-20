__attribute__((noinline)) int consume(int a,int b){return a*10+b;}
int main(int argc,char **argv){
  int a,b;
  if(argc>1){a=11;b=1; __asm__ volatile("" : "+r"(a),"+r"(b));}
  else {a=22;b=2; __asm__ volatile("" : "+r"(a),"+r"(b));}
  return consume(a,b);
}
