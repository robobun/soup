#!/bin/sh

echo ${0}
echo ${1}
echo ${2}${2}
echo ${1}0
echo "${3}"
echo ${1:-none} ${2:+two} ${3:-none} ${4:+four}
echo ${#1} ${1%.*} ${1##*.} ${#4}
echo ${10} ${11:-none} ${12}0 ${#10}
