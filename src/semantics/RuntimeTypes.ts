export interface RuntimeParameterInfo {
  name: string;
  type: string;
}

export interface RuntimePrototype {
  name: string;
  ret: string;
  args: RuntimeParameterInfo[];
}
