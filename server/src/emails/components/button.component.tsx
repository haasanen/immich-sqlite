import React from 'react';
import { Button, ButtonProps, Text } from 'react-email';
 173da6c1f (fork: immich-sqlite product — browse-only photo library on a single SQLite file)

export const ImmichButton = ({ children, ...props }: ButtonProps) => (
  <Button
    {...props}
    className="border bg-immich-primary rounded-full no-underline hover:no-underline text-white hover:text-gray-50 font-bold uppercase"
  >
    <Text className="my-3 mx-8">{children}</Text>
  </Button>
);
