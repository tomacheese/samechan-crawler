#!/bin/sh

while :
do
  node dist/main.js

  # 再起動前に 10 分待機する
  echo "Waiting 10 minutes before restarting..."
  sleep 600
done
